package models.api

import models.cluster.ClusterTable
import models.label.{LabelSource, LabelTable}
import models.user.UserStatTable
import models.utils.MyPostgresProfile.api.{given, *}
import models.utils.{AiTagConfidence, FilteredTables, LatLngBBox}
import models.validation.LabelValidationTable
import org.scalatestplus.play.guice.GuiceOneAppPerSuite
import play.api.Application
import play.api.inject.guice.GuiceApplicationBuilder
import util.{ApiVisibleLabels, RolledBackDb, SidewalkSpec}

import java.time.{OffsetDateTime, ZoneOffset}

/**
 * Who or what is behind each record the public API serves (#5056): the model that placed a label, the AI validator's
 * read of it, the model that cast a vote, and which account is the AI's.
 *
 * Most cities have no AI-placed label, so each test adds the AI rows it needs to real records in a rolled-back
 * transaction. The row readers are positional, so reading a seeded row back proves each column lands in its field.
 */
class RecordProvenanceSpec extends SidewalkSpec with GuiceOneAppPerSuite with RolledBackDb {

  override def fakeApplication(): Application =
    GuiceApplicationBuilder().disable[modules.ActorModule].build()

  private lazy val labelTable: LabelTable                     = app.injector.instanceOf[LabelTable]
  private lazy val clusterTable: ClusterTable                 = app.injector.instanceOf[ClusterTable]
  private lazy val labelValidationTable: LabelValidationTable = app.injector.instanceOf[LabelValidationTable]
  private lazy val userStatTable: UserStatTable               = app.injector.instanceOf[UserStatTable]

  private val modelTrainedOn     = OffsetDateTime.of(2025, 8, 21, 0, 0, 0, 0, ZoneOffset.UTC)
  private val validatorTrainedOn = OffsetDateTime.of(2025, 1, 26, 0, 0, 0, 0, ZoneOffset.UTC)
  private val taggerTrainedOn    = OffsetDateTime.of(2024, 12, 3, 0, 0, 0, 0, ZoneOffset.UTC)

  // Roughly 100 m across.
  private def boxAround(lng: Double, lat: Double): LatLngBBox =
    LatLngBBox(minLat = lat - 0.0005, minLng = lng - 0.0005, maxLat = lat + 0.0005, maxLng = lng + 0.0005)

  /** A label the API serves that the AI neither placed nor assessed, and where it is: (label id, lng, lat). */
  private lazy val untouchedLabel: Option[(Int, Double, Double)] = run(
    sql"""SELECT label.label_id, label_point.lng, label_point.lat
          #${ApiVisibleLabels.positionedFromWhere}
            AND NOT #${FilteredTables.isAiUser("label.user_id")}
            AND NOT EXISTS (SELECT 1 FROM label_ai_info WHERE label_ai_info.label_id = label.label_id)
            AND NOT EXISTS (SELECT 1 FROM label_ai_assessment WHERE label_ai_assessment.label_id = label.label_id)
          ORDER BY label.label_id DESC
          LIMIT 1""".as[(Int, Double, Double)].headOption
  )

  /** Hands the account that placed a label the AI role, which makes every label it placed the AI's. */
  private def makeAuthorAi(labelId: Int): DBIO[Int] =
    sqlu"""UPDATE sidewalk_login.user_role
           SET role = 'AI'
           WHERE user_id = (SELECT label.user_id FROM label WHERE label.label_id = $labelId)"""

  /** Records the model behind a label, the way `/ai/submitLabelsOnPano` does for one the AI places. */
  private def insertAiInfo(labelId: Int): DBIO[Int] =
    sqlu"""INSERT INTO label_ai_info (label_id, confidence, api_version, model_id, model_training_date)
           VALUES ($labelId, 0.93, 'spec-5056', 'spec-labeler@abc123', '2025-08-21T00:00:00Z')"""

  /** @param ofCurrentType False to assess the label as a type it does not have, as if its type changed afterwards. */
  private def insertAssessment(
      labelId: Int,
      model: String,
      result: String,
      ofCurrentType: Boolean = true,
      daysAgo: Int = 0,
      validationId: Option[Int] = None
  ): DBIO[Int] =
    sqlu"""INSERT INTO label_ai_assessment
               (label_id, label_type, validation_result, validation_accuracy, validation_confidence, tags_confidence,
                api_version, validator_model_id, validator_training_date, validator_revision, tagger_model_id,
                tagger_training_date, tagger_revision, timestamp, label_validation_id, ai_image_source)
           SELECT label.label_id,
                  CASE WHEN $ofCurrentType THEN label.label_type
                       WHEN label.label_type = 'CurbRamp' THEN 'Obstacle'::label_type
                       ELSE 'CurbRamp'::label_type END,
                  $result::validation_option, 0.95, 0.88, '[{"tag": "narrow", "confidence": 0.12}]'::jsonb,
                  'spec-5056', $model, '2025-01-26T00:00:00Z', 'rev-validator', 'spec-tagger', '2024-12-03T00:00:00Z',
                  'rev-tagger', now() - make_interval(days => $daysAgo), $validationId, 'download'
           FROM label
           WHERE label.label_id = $labelId"""

  "The rawLabels query" should {
    "call a label the AI's by its account's role, and name the model behind it when one is on record" in {
      assume(untouchedLabel.isDefined, "no API-visible label without AI rows in this schema; needs a seeded DB")
      val (labelId, lng, lat) = untouchedLabel.get
      val nearby              = RawLabelFiltersForApi(bbox = Some(boxAround(lng, lat)))

      val (before, noModel, after, aiOnly, humanOnly, withoutAi) = runRolledBack(for {
        before    <- labelTable.getLabelDataWithFilters(nearby)
        _         <- makeAuthorAi(labelId)
        noModel   <- labelTable.getLabelDataWithFilters(nearby)
        _         <- insertAiInfo(labelId)
        after     <- labelTable.getLabelDataWithFilters(nearby)
        aiOnly    <- labelTable.getLabelDataWithFilters(nearby.copy(labelSource = LabelSource.Ai))
        humanOnly <- labelTable.getLabelDataWithFilters(nearby.copy(labelSource = LabelSource.Human))
        withoutAi <- labelTable.getLabelDataWithFilters(nearby.copy(aiProvenance = false))
      } yield (before, noModel, after, aiOnly, humanOnly, withoutAi))

      val labelBefore = before.find(_.labelId == labelId).value
      labelBefore.labelSource mustBe LabelSource.Human
      labelBefore.aiLabel mustBe None

      // The AI's label is the AI's even with no model on record for it.
      val labelWithNoModel = noModel.find(_.labelId == labelId).value
      labelWithNoModel.labelSource mustBe LabelSource.Ai
      labelWithNoModel.aiLabel mustBe None

      val labelAfter = after.find(_.labelId == labelId).value
      labelAfter.labelSource mustBe LabelSource.Ai
      labelAfter.aiLabel mustBe Some(AiLabelForApi("spec-labeler@abc123", modelTrainedOn, 0.93, "spec-5056"))
      // The AI columns shifted nothing: every other field reads as it did.
      labelAfter.copy(aiPlaced = false, aiLabel = None) mustBe labelBefore

      // The join adds and drops no label, and the filter splits them cleanly.
      after.map(_.labelId) mustBe before.map(_.labelId)
      aiOnly.map(_.labelId) must contain(labelId)
      aiOnly.foreach(_.labelSource mustBe LabelSource.Ai)
      humanOnly.foreach(_.labelSource mustBe LabelSource.Human)
      (aiOnly ++ humanOnly).map(_.labelId).sorted mustBe after.map(_.labelId)

      // A reader that skips the AI joins gets the same labels, each without its AI fields.
      withoutAi mustBe after.map(_.copy(aiLabel = None, aiAssessment = None))
    }

    "report the newest assessment of the label's current type, and never one of a type it has lost" in {
      assume(untouchedLabel.isDefined, "no API-visible label without AI rows in this schema; needs a seeded DB")
      val (labelId, lng, lat) = untouchedLabel.get
      val nearby              = RawLabelFiltersForApi(bbox = Some(boxAround(lng, lat)))

      val (before, staleOnly, after, withTags) = runRolledBack(for {
        before    <- labelTable.getLabelDataWithFilters(nearby)
        _         <- insertAssessment(labelId, "spec-other-type", "Disagree", ofCurrentType = false)
        staleOnly <- labelTable.getLabelDataWithFilters(nearby)
        _         <- insertAssessment(labelId, "spec-older", "Disagree", daysAgo = 2)
        _         <- insertAssessment(labelId, "spec-newer", "Agree", daysAgo = 1)
        after     <- labelTable.getLabelDataWithFilters(nearby)
        withTags  <- labelTable.getLabelDataWithFilters(nearby.copy(includeTagsConfidence = true))
      } yield (before, staleOnly, after, withTags))

      staleOnly.find(_.labelId == labelId).value.aiAssessment mustBe None

      val assessment = after.find(_.labelId == labelId).value.aiAssessment.value
      assessment.validatorModelId mustBe "spec-newer"
      assessment.validationResult mustBe "Agree"
      assessment.validationConfidence mustBe 0.88
      assessment.validationAccuracy mustBe 0.95
      assessment.validatorTrainingDate mustBe validatorTrainedOn
      assessment.validatorRevision mustBe Some("rev-validator")
      assessment.taggerModelId mustBe Some("spec-tagger")
      assessment.taggerTrainingDate mustBe Some(taggerTrainedOn)
      assessment.taggerRevision mustBe Some("rev-tagger")
      // The per-tag scores come only on request, and asking changes nothing else.
      assessment.tagsConfidence mustBe None
      val assessmentWithTags = withTags.find(_.labelId == labelId).value.aiAssessment.value
      assessmentWithTags.tagsConfidence mustBe Some(Seq(AiTagConfidence("narrow", 0.12)))
      assessmentWithTags.copy(tagsConfidence = None) mustBe assessment
      assessment.apiVersion mustBe "spec-5056"
      assessment.assessedAt.getOffset mustBe ZoneOffset.UTC

      // Three assessments of one label still make one row, and being assessed doesn't make a label the AI's.
      after.map(_.labelId) mustBe before.map(_.labelId)
      after.find(_.labelId == labelId).value.labelSource mustBe LabelSource.Human
      after.find(_.labelId == labelId).value.copy(aiAssessment = None) mustBe before.find(_.labelId == labelId).value
    }
  }

  "The labelClusters query" should {
    "count the AI's labels in a cluster apart from people's, and say who placed each member" in {
      // A cluster with a label the AI did not place, to hand to the AI.
      val candidate = run(
        sql"""SELECT cluster.cluster_id, ST_X(cluster.geom), ST_Y(cluster.geom)
              FROM cluster
              INNER JOIN cluster_label ON cluster.cluster_id = cluster_label.cluster_id
              INNER JOIN label ON cluster_label.label_id = label.label_id
              WHERE NOT #${FilteredTables.isAiUser("label.user_id")}
              ORDER BY cluster.cluster_id DESC
              LIMIT 1""".as[(Int, Double, Double)].headOption
      )
      assume(candidate.isDefined, "no cluster with a label a person placed in this schema; needs a clustered DB")
      val (clusterId, lng, lat) = candidate.get
      val nearby                = LabelClusterFiltersForApi(bbox = Some(boxAround(lng, lat)), includeRawLabels = true)

      val before = run(clusterTable.getLabelClustersV3(nearby)).find(_.labelClusterId == clusterId)
      assume(before.isDefined, "the newest cluster is one the API leaves out; needs a different DB")
      val humanLabel   = before.value.labels.value.find(_.labelSource == LabelSource.Human).value
      val humanLabelId = humanLabel.labelId
      // The whole account becomes the AI's, so every label of its in the cluster changes hands.
      val handedOver = before.value.labels.value.count(_.userId == humanLabel.userId)

      val (withLabels, withoutLabels) = runRolledBack(for {
        _             <- makeAuthorAi(humanLabelId)
        withLabels    <- clusterTable.getLabelClustersV3(nearby)
        withoutLabels <- clusterTable.getLabelClustersV3(nearby.copy(includeRawLabels = false))
      } yield (withLabels, withoutLabels))
      val after = withLabels.find(_.labelClusterId == clusterId).value

      before.value.aiLabelCount + before.value.humanLabelCount mustBe before.value.clusterSize
      after.aiLabelCount mustBe before.value.aiLabelCount + handedOver
      after.humanLabelCount mustBe before.value.humanLabelCount - handedOver
      after.labels.value.find(_.labelId == humanLabelId).value.labelSource mustBe LabelSource.Ai
      after.labels.value.count(_.labelSource == LabelSource.Ai) mustBe after.aiLabelCount
      // The counts sit between columns the row reader takes by position; the rest must read as before.
      after.copy(aiLabelCount = 0, humanLabelCount = 0, labels = None) mustBe
        before.value.copy(aiLabelCount = 0, humanLabelCount = 0, labels = None)
      withoutLabels.find(_.labelClusterId == clusterId).value mustBe after.copy(labels = None)
    }
  }

  "The validations query" should {
    "name the model behind a vote saved with an assessment, and none behind any other vote" in {
      val candidate = run(
        sql"""SELECT label_validation.label_validation_id, label_validation.label_id
              FROM #${FilteredTables.votesCast()}
              WHERE NOT EXISTS (
                SELECT 1
                FROM label_ai_assessment
                WHERE label_ai_assessment.label_validation_id = label_validation.label_validation_id
              )
              ORDER BY label_validation.label_validation_id DESC
              LIMIT 1""".as[(Int, Int)].headOption
      )
      assume(candidate.isDefined, "no vote without an AI assessment in this schema; needs a seeded DB")
      val (validationId, labelId) = candidate.get
      val votesOnLabel = labelValidationTable.getValidationsForApi(ValidationFiltersForApi(labelId = Some(labelId)))

      def asVotes(rows: Seq[models.validation.ValidationRowForApi]): Seq[ValidationDataForApi] =
        rows.map(labelValidationTable.tupleToValidationDataForApi).sortBy(_.labelValidationId)

      val (before, after) = runRolledBack(for {
        before <- votesOnLabel.result
        _      <- insertAssessment(labelId, "spec-validator", "Agree", validationId = Some(validationId))
        after  <- votesOnLabel.result
      } yield (asVotes(before), asVotes(after)))

      val voteBefore = before.find(_.labelValidationId == validationId).value
      voteBefore.validatorModelId mustBe None
      voteBefore.validatorTrainingDate mustBe None
      voteBefore.validatorRevision mustBe None

      val voteAfter = after.find(_.labelValidationId == validationId).value
      voteAfter.validatorModelId mustBe Some("spec-validator")
      voteAfter.validatorTrainingDate mustBe Some(validatorTrainedOn)
      voteAfter.validatorRevision mustBe Some("rev-validator")

      // Every other vote on the label reads as it did, and none is listed twice.
      after.filterNot(_.labelValidationId == validationId) mustBe before.filterNot(_.labelValidationId == validationId)
      after.map(_.labelValidationId).distinct.size mustBe after.size
    }
  }

  "The userStats query" should {
    "mark the AI's account and no one else's" in {
      val aiUserIds = run(sql"SELECT user_id FROM sidewalk_login.user_role WHERE role = 'AI'".as[String]).toSet
      val stats     = run(userStatTable.getStatsForApiWithFilters())

      stats.filter(_.isAi).map(_.userId).toSet mustBe stats.map(_.userId).toSet.intersect(aiUserIds)
    }
  }
}
