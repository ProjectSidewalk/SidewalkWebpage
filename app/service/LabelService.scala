package service

import com.google.inject.ImplementedBy
import controllers.helper.ValidateHelper.ValidateParams
import formats.json.ValidateFormats.ValidationMissionProgress
import models.gallery.GalleryOrder
import models.label.{Tag, *}
import models.mission.{Mission, MissionTable, MissionType}
import models.pano.PanoSource
import models.route.UserRouteTable
import models.user.{Role, SidewalkUserWithRole}
import models.utils.CommonUtils.UiSource
import models.utils.MyPostgresProfile.api.*
import models.utils.{ExcludedTag, LatLngBBox, MyPostgresProfile}
import models.validation.{
  GoldExampleTable,
  LabelValidationTable,
  ValidationLabelFilter,
  ValidationOption,
  ValidationReason,
  ValidationResultCounts
}
import models.validation.ValidationQueuePolicy.ValidationQueue
import org.apache.pekko.stream.scaladsl.Source
import play.api.Logger
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}
import slick.dbio.DBIO

import javax.inject.*
import scala.concurrent.{ExecutionContext, Future}
import scala.util.Random

case class ValidationTaskPostReturnValue(
    hasMissionAvailable: Option[Boolean],
    mission: Option[Mission],
    labels: Seq[LabelValidationMetadata],
    adminData: Seq[AdminValidationData],
    progress: Option[ValidationResultCounts]
)

@ImplementedBy(classOf[LabelServiceImpl])
trait LabelService {
  def countLabelsInRegion(regionId: Int): Future[Int]
  def selectAllTags: DBIO[Seq[models.label.Tag]]
  def selectAllTagsFuture: Future[Seq[models.label.Tag]]
  def selectTagsByLabelType(labelType: LabelType): Future[Seq[models.label.Tag]]
  def getTagsForCurrentCity: Future[Seq[models.label.Tag]]
  def cleanTagList(tags: Seq[String], labelType: LabelType): DBIO[Seq[String]]
  def severityFor(labelType: LabelType, severity: Option[Int]): Option[Int]
  def findLabel(labelId: Int): Future[Option[Label]]
  def getSingleLabelMetadata(labelId: Int, userId: String): Future[Option[LabelMetadata]]
  def getLabelLatLng(labelId: Int): Future[Option[LatLng]]
  def getRecentLabelMetadata(takeN: Int): Future[Seq[LabelMetadata]]
  def getExtraAdminValidateData(labelIds: Seq[Int]): Future[Seq[AdminValidationData]]
  def getLabelsForLabelMap(
      regionIds: Seq[Int],
      routeIds: Seq[Int],
      aiValOptions: Seq[String],
      bbox: Option[LatLngBBox],
      batchSize: Int
  ): Source[LabelForLabelMap, ?]
  def getGalleryLabels(
      n: Int,
      labelTypes: Set[LabelType],
      loadedLabelIds: Set[Int],
      valOptions: Set[String],
      regionIds: Set[Int],
      severity: Set[Option[Int]],
      tagsByLabelType: Map[LabelType, Set[String]],
      aiValOptions: Set[String],
      userId: String,
      order: GalleryOrder = GalleryOrder.Random,
      staticImageryOnly: Boolean = false,
      labelIds: Seq[Int] = Seq.empty,
      source: LabelSource = LabelSource.All,
      includeLowQuality: Boolean = false,
      votableOnly: Boolean = false
  ): Future[Seq[LabelValidationMetadata]]
  def retrieveLabelListForValidation(
      userId: String,
      n: Int,
      viewer: PanoSource,
      labelType: LabelType,
      queues: Seq[ValidationQueue],
      filter: ValidationLabelFilter,
      unvalidatedOnly: Boolean = false,
      excludedLabelIds: Set[Int] = Set.empty
  ): Future[Seq[LabelValidationMetadata]]
  def getDataForValidationPages(
      user: SidewalkUserWithRole,
      labelCount: Int,
      validateParams: ValidateParams
  ): Future[ValidationTaskPostReturnValue]
  def getDataForValidatePostRequest(
      user: SidewalkUserWithRole,
      missionProgress: Option[ValidationMissionProgress],
      validateParams: ValidateParams
  ): Future[ValidationTaskPostReturnValue]
  def getMoreLabelsToValidate(
      user: SidewalkUserWithRole,
      labelType: LabelType,
      labelsNeeded: Int,
      excludedLabelIds: Set[Int],
      validateParams: ValidateParams
  ): Future[(Seq[LabelValidationMetadata], Seq[AdminValidationData])]
  def getRecentValidatedLabelsForUser(
      userId: String,
      labelTypes: Set[LabelType],
      nPerType: Int
  ): Future[Map[LabelType, Seq[LabelMetadataUserDash]]]
  def recordMistakeVote(labelId: Int, userId: String, agrees: Boolean): Future[Boolean]
  def recordMistakeNote(labelId: Int, userId: String, comment: Option[String]): Future[Boolean]
  def getLabelsToResume(regionId: Int, userRouteId: Option[Int], userId: String): Future[Seq[ResumeLabelMetadata]]
  def insertLabel(label: Label): DBIO[Int]
}

/** The parts of Validate's label-type selection that are pure arithmetic, so they can be tested without a database. */
object LabelServiceImpl {

  /**
   * How many labels Gallery's review list checks imagery for at a time (#5444).
   *
   * Sized to stay in the same order as the filtered path's per-type batches, so a 500-id list costs the provider no
   * more concurrency than an ordinary Gallery page does.
   */
  val ImageryCheckChunkSize: Int = 50

  /** Most mistakes per label type the user dashboard can ask for; a huge count would check imagery for thousands. */
  val MaxMistakesPerType: Int = 50

  /** Examples read per mission (#1445), so one whose imagery just dropped doesn't cost the validator the example. */
  val GoldExampleCandidates: Int = 3

  /**
   * How many batches with nothing viewable in them a fixed-order walk reads past before giving up (#2705).
   *
   * Bounds the cost of a dead prefix: with a page of 30 the sorted Gallery reads at most this many batches of 150
   * rows, and checks their imagery, before answering with what it has. Past that the admin sees a short page where
   * thousands of labels may remain, which is the trade against a request that walks a whole city. Genuinely expired
   * panos are remembered by `pano_data` after their first check, so a dead prefix costs the provider nothing on
   * later requests; what this cap also bounds is the walk's behaviour while a provider is answering inconclusively
   * (a timeout, a throttle), which the check cannot tell from "gone" and so counts the same way.
   */
  val MaxEmptyBatches: Int = 10

  /**
   * The labels of `batch` that `viewable` kept, in `batch`'s order.
   *
   * `checkImageryBatch` hands back crop-backed labels first, which is harmless to a shuffled batch and wrong for one
   * in a caller's order: keeping the first n of the crop-first list would swap a cropped label in for a top-ranked
   * one. Pure, so the order restore can be pinned without a database.
   *
   * @param batch    A batch as the query returned it.
   * @param viewable Those of its labels whose imagery can be shown, in whatever order the check returned them.
   */
  def restoreBatchOrder[A <: BasicLabelMetadata](batch: Seq[A], viewable: Seq[A]): Seq[A] = {
    val kept: Set[Int] = viewable.map(_.labelId).toSet
    batch.filter(l => kept.contains(l.labelId))
  }

  /**
   * Splits `n` labels across `types` as evenly as possible, summing to exactly `n`; the remainder goes to the first
   * types, so callers shuffle `types` to keep it fair.
   *
   * @return Each type's share, omitting types whose share would be 0.
   */
  def spreadAcrossTypes(types: Seq[LabelType], n: Int): Seq[(LabelType, Int)] = {
    if (types.isEmpty || n <= 0) Seq.empty
    else {
      val base: Int      = n / types.size
      val remainder: Int = n % types.size
      types.zipWithIndex
        .map { case (labelType, i) => labelType -> (base + (if (i < remainder) 1 else 0)) }
        .filter(_._2 > 0)
    }
  }

  /**
   * Fetches `n` labels spread across `types`, re-spreading the share of any type that comes back short over the
   * types that filled theirs, round by round, until `n` are found or every type is spent.
   *
   * A short type is only treated as dry for this request: `findValidLabelsForType` ends a random walk at the first
   * batch that adds nothing viewable, so a cluster of dead imagery can cut a live type short. It is asked again on the
   * next page. Each round either fills the request or drops a type, so there are at most `types.size + 1` rounds.
   *
   * @param excluded Label ids no round may return (the client's loaded labels); each round adds what it found.
   * @param fetch    Fetches up to `count` labels of one type, none of them in the excluded set.
   * @return         The labels found, at most `n`, grouped by round (callers shuffle).
   */
  def fillAcrossTypes[A <: BasicLabelMetadata](types: Set[LabelType], n: Int, excluded: Set[Int])(
      fetch: (LabelType, Int, Set[Int]) => Future[Seq[A]]
  )(using ExecutionContext): Future[Seq[A]] = {
    def round(types: Set[LabelType], excluded: Set[Int], found: Seq[A]): Future[Seq[A]] = {
      val quotas: Seq[(LabelType, Int)] = spreadAcrossTypes(Random.shuffle(types.toSeq), n - found.size)
      if (quotas.isEmpty) Future.successful(found)
      else {
        Future
          .sequence(quotas.map { case (labelType, quota) =>
            fetch(labelType, quota, excluded).map(labels => (labelType, quota, labels.take(quota)))
          })
          .flatMap { results =>
            val newLabels: Seq[A]      = results.flatMap(_._3)
            val ranDry: Set[LabelType] = results.collect { case (t, quota, ls) if ls.size < quota => t }.toSet
            if (ranDry.isEmpty) Future.successful(found ++ newLabels)
            else round(types -- ranDry, excluded ++ newLabels.map(_.labelId), found ++ newLabels)
          }
      }
    }
    round(types, excluded, Seq.empty)
  }

  /** Keeps a requested mistakes-per-type count between 1 and [[MaxMistakesPerType]]. */
  def clampMistakesPerType(n: Int): Int = math.max(1, math.min(MaxMistakesPerType, n))

  /**
   * Picks the queue a mission is chosen from, and the label types that queue can fill a mission with.
   *
   * The cascade is walked in order and the first queue with at least one such type wins, so Expert Validate falls
   * back from triage to the crowd's queue and finally to everything rather than stalling when a queue empties out.
   *
   * @param candidates        Per-type counts, already narrowed to the types this mission may use.
   * @param queues            The cascade, in order.
   * @param missionLength     How many labels a mission needs.
   * @param allowShortMission If no queue can fill a whole mission, take one with any labels (a filtered page's pool).
   * @return                  The winning queue and its types; `(Any, empty)` when no queue qualifies, which leaves
   *                          the caller with no label type to serve.
   */
  private[service] def chooseQueueAndTypes(
      candidates: Seq[LabelTypeValidationsLeft],
      queues: Seq[ValidationQueue],
      missionLength: Int,
      allowShortMission: Boolean
  ): (ValidationQueue, Seq[LabelTypeValidationsLeft]) = {
    def firstQueueHolding(minLabels: Int): Option[(ValidationQueue, Seq[LabelTypeValidationsLeft])] =
      queues
        .map(queue => (queue, candidates.filter(_.canFill(queue, minLabels))))
        .find { case (_, types) => types.nonEmpty }

    firstQueueHolding(missionLength)
      .orElse(if (allowShortMission) firstQueueHolding(1) else None)
      .getOrElse((ValidationQueue.Any, Seq.empty[LabelTypeValidationsLeft]))
  }

  /**
   * The block face a NoSidewalk label sits on, as the key a mission dedupes by (#5285).
   *
   * An unsided label (within 1 m of the centerline) is a face of its own, so two unsided labels on one street stay two
   * candidates rather than collapsing into one.
   *
   * @param streetEdgeId   The label's street.
   * @param side           Which side of it, None when unsided.
   * @param unsidedLabelId The label itself, set only when it is unsided.
   */
  private[service] case class FaceKey(streetEdgeId: Int, side: Option[StreetSide], unsidedLabelId: Option[Int])

  private[service] object FaceKey {
    def of(streetEdgeId: Int, side: Option[StreetSide], labelId: Int): FaceKey =
      FaceKey(streetEdgeId, side, if (side.isEmpty) Some(labelId) else None)

    def of(label: LabelValidationMetadata): FaceKey = of(label.streetEdgeId, label.streetSide, label.labelId)
  }

  /**
   * Picks one label per block face from `candidates`, faces on streets no pick has touched yet first (#5285).
   *
   * Two passes: first every candidate whose face and street are both new, then any whose face is new, each in the
   * candidates' order. Walking in order means "one per face" keeps the face's highest-ranked label, which is why the
   * NoSidewalk fetch does not shuffle. Every face is picked from rather than only a mission's worth: the caller checks
   * imagery next and keeps what it needs, and a pick that fails that check should not cost a face further down. Filling
   * with a second label from a face the mission already holds is the caller's decision, not this method's.
   *
   * @param candidates Labels in priority order.
   * @param heldFaces  Faces the mission already holds, whose streets count as touched.
   * @return           One label per face not already held, distinct-street picks first.
   */
  private[service] def spreadAcrossFaces(
      candidates: Seq[LabelValidationMetadata],
      heldFaces: Set[FaceKey]
  ): Seq[LabelValidationMetadata] = {
    val picked      = scala.collection.mutable.ArrayBuffer.empty[LabelValidationMetadata]
    val pickedIds   = scala.collection.mutable.Set.empty[Int]
    val usedFaces   = scala.collection.mutable.Set.empty[FaceKey] ++ heldFaces
    val usedStreets = scala.collection.mutable.Set.empty[Int] ++ heldFaces.map(_.streetEdgeId)

    def take(label: LabelValidationMetadata): Unit = {
      picked += label
      pickedIds += label.labelId
      usedFaces += FaceKey.of(label)
      usedStreets += label.streetEdgeId
    }

    candidates.foreach { label =>
      if (!usedFaces.contains(FaceKey.of(label)) && !usedStreets.contains(label.streetEdgeId)) take(label)
    }
    candidates.foreach { label => if (!usedFaces.contains(FaceKey.of(label))) take(label) }
    // Back to the candidates' order: the second pass appended its picks after the first's.
    candidates.filter(label => pickedIds.contains(label.labelId))
  }
}

@Singleton
class LabelServiceImpl @Inject() (
    protected val dbConfigProvider: DatabaseConfigProvider,
    configService: ConfigService,
    panoDataService: PanoDataService,
    labelTable: LabelTable,
    tagTable: TagTable,
    labelValidationTable: LabelValidationTable,
    labelHistoryTable: LabelHistoryTable,
    userRouteTable: UserRouteTable,
    missionService: MissionService,
    goldExampleTable: GoldExampleTable
)(using ec: ExecutionContext)
    extends LabelService
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  private val logger = Logger(this.getClass)

  /**
   * Only the plain Validate pages carry an example (#1445): a filtered page or Expert Validate asked for particular
   * labels. Admins pin the examples, so they are never quizzed on them.
   */
  private def goldExampleEligible(user: SidewalkUserWithRole, validateParams: ValidateParams): Boolean =
    !validateParams.adminVersion && validateParams.regionIds.isEmpty && !validateParams.unvalidatedOnly &&
      !Role.ADMIN_ROLES.contains(user.role)

  /**
   * Cheap checks before the label query (#1445): this mission's example, if any, is unanswered (a reload rebuilds
   * the mission with one), and some pin teaches a lesson this user isn't done with.
   */
  private def owedGoldExample(userId: String, missionId: Int): DBIO[Boolean] =
    goldExampleTable.answeredInMission(missionId).flatMap { answered =>
      if (answered) DBIO.successful(false) else goldExampleTable.anyOpen(userId)
    }

  /**
   * The mission's labels with one training example slipped in while the validator is owed one (#1445). It takes one
   * of the `n` slots, never the first so they have settled in, and its serve is recorded so the vote on it can be
   * told from a real validation (`ValidateController`). A reload keeps the example unless it became unservable
   * (#6075). A mission of only the example is no mission.
   *
   * @param fetch The ordinary labels: how many, and the example's id. Pinned labels are already out of the queue; the
   *              id is passed so the example's block face counts as taken (#5285).
   */
  private def withGoldExample(
      user: SidewalkUserWithRole,
      missionId: Int,
      labelType: LabelType,
      n: Int,
      viewer: PanoSource,
      validateParams: ValidateParams
  )(fetch: (Int, Set[Int]) => Future[Seq[LabelValidationMetadata]]): Future[Seq[LabelValidationMetadata]] = {
    def pickExample: Future[Option[(LabelValidationMetadata, ValidationReason)]] = db
      .run(goldExampleTable.pendingInMission(missionId).flatMap { pending =>
        labelTable
          .goldExampleForValidationQuery(user.userId, viewer, labelType, configService.getAiTagSuggestionsEnabled,
            pending)
          .take(LabelServiceImpl.GoldExampleCandidates)
          .result
      })
      .flatMap { candidates =>
        // A label whose type changed since it was pinned carries a reason the new type has no words for.
        val teachable = candidates.filter { case (_, reason) =>
          ValidationReason.offered(labelType, ValidationOption.Disagree).contains(reason)
        }
        checkImageryBatch(teachable.map(_._1), useCrops = false).map { viewable =>
          teachable.find { case (meta, _) => viewable.exists(_.labelId == meta.labelId) }
        }
      }

    if (!goldExampleEligible(user, validateParams) || n < 2) fetch(n, Set.empty)
    else
      db.run(owedGoldExample(user.userId, missionId)).flatMap { owed =>
        if (!owed) fetch(n, Set.empty)
        else
          pickExample.flatMap {
            case None                 => fetch(n, Set.empty)
            case Some((meta, reason)) =>
              fetch(n - 1, Set(meta.labelId)).flatMap { labels =>
                if (labels.isEmpty) Future.successful(labels)
                else
                  db.run(goldExampleTable.recordServe(meta.labelId, user.userId, missionId, reason)).map { _ =>
                    val at: Int = 1 + Random.nextInt(labels.size)
                    val crop    = panoDataService.cropUrl(meta.labelId, meta.labelType)
                    labels.patch(at, Seq(meta.copy(goldReason = Some(reason), goldCropUrl = crop)), 0)
                  }
              }
          }
      }
  }

  /** A mission's tally of votes, with the training example's answer counted as the vote the validator gave (#1445). */
  private def missionTally(missionId: Int): DBIO[ValidationResultCounts] =
    for {
      votes   <- labelValidationTable.getValidationProgress(missionId)
      answers <- goldExampleTable.answersInMission(missionId)
    } yield ValidationResultCounts(
      votes.agreeCount + answers.agreeCount,
      votes.disagreeCount + answers.disagreeCount,
      votes.unsureCount + answers.unsureCount
    )

  /**
   * Gets the total label count in a region across all users.
   * @param regionId ID of the region to count labels in
   */
  def countLabelsInRegion(regionId: Int): Future[Int] = db.run(labelTable.countLabelsInRegion(regionId))

  def selectAllTags: DBIO[Seq[models.label.Tag]] =
    configService.cachedDBIO[Seq[models.label.Tag]]("selectAllTags()")(tagTable.selectAllTags)

  def selectAllTagsFuture: Future[Seq[models.label.Tag]] =
    db.run(selectAllTags)

  def selectTagsByLabelTypeDbio(labelType: LabelType): DBIO[Seq[models.label.Tag]] = {
    selectAllTags.map(_.filter(_.labelType == labelType))
  }

  def selectTagsByLabelType(labelType: LabelType): Future[Seq[models.label.Tag]] =
    db.run(selectTagsByLabelTypeDbio(labelType))

  def getTagsForCurrentCity: Future[Seq[models.label.Tag]] = {
    db.run(for {
      excludedTags: Seq[ExcludedTag] <- configService.getExcludedTags
      allTags: Seq[Tag]              <- selectAllTags
    } yield {
      allTags.filterNot(t => excludedTags.exists(et => et.tag == t.tag && et.labelType == t.labelType.name))
    })
  }

  def findConflictingTags(tags: Set[String], labelType: LabelType): DBIO[Seq[String]] = {
    selectTagsByLabelTypeDbio(labelType).map { (allTags: Seq[models.label.Tag]) =>
      allTags.filter(tag => tags.contains(tag.tag) && tag.mutuallyExclusiveWith.exists(tags.contains)).map(_.tag)
    }
  }

  /**
   * Removes any tags that are invalid or conflicting.
   * @param tags List of tags to clean
   * @param labelType Label type to filter tags by
   * @return Cleaned list of tags
   */
  def findLabel(labelId: Int): Future[Option[Label]] = db.run(labelTable.find(labelId))

  /** A severity a label of this type can carry: the one given, or none for an unrated type. */
  def severityFor(labelType: LabelType, severity: Option[Int]): Option[Int] =
    if (labelType.ratingScale == RatingScale.Unrated) None else severity

  def cleanTagList(tags: Seq[String], labelType: LabelType): DBIO[Seq[String]] = {
    for {
      validTags: Seq[String] <- selectTagsByLabelTypeDbio(labelType).map(_.map(_.tag))
      cleanedTags: Seq[String] = tags.distinct.filter(t => validTags.contains(t))
      conflictingTags: Seq[String] <- findConflictingTags(cleanedTags.toSet, labelType)
    } yield {
      if (conflictingTags.nonEmpty) {
        logger.warn(s"Tag list has conflicting tags, removing all that conflict: ${conflictingTags.mkString(", ")}")
        cleanedTags.filterNot(conflictingTags.contains)
      } else {
        cleanedTags
      }
    }
  }

  def getSingleLabelMetadata(labelId: Int, userId: String): Future[Option[LabelMetadata]] =
    db.run(labelTable.getRecentLabelsMetadata(1, Some(userId), Some(labelId)).map(_.headOption))

  def getLabelLatLng(labelId: Int): Future[Option[LatLng]] = db.run(labelTable.getLabelLatLng(labelId))

  def getRecentLabelMetadata(takeN: Int): Future[Seq[LabelMetadata]] = db.run(labelTable.getRecentLabelsMetadata(takeN))

  def getExtraAdminValidateData(labelIds: Seq[Int]): Future[Seq[AdminValidationData]] =
    db.run(labelTable.getExtraAdminValidateData(labelIds))

  def getLabelsForLabelMap(
      regionIds: Seq[Int],
      routeIds: Seq[Int],
      aiValOptions: Seq[String],
      bbox: Option[LatLngBBox],
      batchSize: Int
  ): Source[LabelForLabelMap, ?] =
    // `.transactionally` is required for Postgres to honor fetchSize and stream instead of materializing (#3932). It
    // also means a pooled connection stays checked out, transaction open, for the whole response rather than just the
    // query: `Ok.chunked` backpressures from the client socket, so a slow reader pins a pool connection until it
    // finishes. Prod bounds that with idle_in_transaction_session_timeout=120s, which a fetch-to-fetch gap longer
    // than that trips — the stream then fails mid-flight, and `logStreamFailures` is the only trace (see #4161).
    Source.fromPublisher(
      db.stream(
        labelTable
          .getLabelsForLabelMap(regionIds, routeIds, aiValOptions, bbox)
          .result
          .transactionally
          .withStatementParameters(fetchSize = batchSize)
      )
    )

  /**
   * Retrieves n labels, split evenly across the requested label types. An empty set of types gives a mix of all.
   * @param n Number of labels to grab.
   * @param labelTypes        Label types to grab, split evenly between them. Empty gives a mix of every type.
   * @param loadedLabelIds    Set of labelIds already grabbed as to not grab them again.
   * @param valOptions        Set of correctness values to filter for: correct, incorrect, unsure, and/or unvalidated.
   * @param regionIds         Set of regions to get labels from. All regions if empty.
   * @param severity          Set of severities the labels grabbed can have.
   * @param tagsByLabelType   Tags each label type is narrowed to; a type absent from the map is not narrowed.
   * @param aiValOptions      Set of AI validations to filter for: correct, incorrect, unsure, and/or unvalidated.
   * @param userId            User ID of the user requesting the labels.
   * @param order             Random (the default), the landing grid's shuffled pool of the newest labels, or a strict
   *                          [[GallerySort]] for the admin's "Sort by" (#2705); see the branches below.
   * @param staticImageryOnly If true, only label types a static (non-pannable) image can carry are returned.
   * @param labelIds          A review list (#5444). Non-empty switches to list mode: exactly these labels, in this
   *                          order, with every other argument above ignored. See the branch below for why.
   * @param source            Whose labels (#6105): the AI's, people's, or all. Ignored by a review list.
   * @param includeLowQuality Include labels by low-quality contributors (#6105); the caller has already checked that
   *                          an admin asked. Ignored by a review list, which waives every quality gate anyway.
   * @param votableOnly       Leave out labels this user placed or has already voted on (#6242). Ignored by a review
   *                          list: the controller reports every requested id that didn't come back as unavailable, so
   *                          excluding voted labels here would call them missing. The client leaves them out instead.
   * @return Seq[LabelValidationMetadata]
   */
  def getGalleryLabels(
      n: Int,
      labelTypes: Set[LabelType],
      loadedLabelIds: Set[Int],
      valOptions: Set[String],
      regionIds: Set[Int],
      severity: Set[Option[Int]],
      tagsByLabelType: Map[LabelType, Set[String]],
      aiValOptions: Set[String],
      userId: String,
      order: GalleryOrder = GalleryOrder.Random,
      staticImageryOnly: Boolean = false,
      labelIds: Seq[Int] = Seq.empty,
      source: LabelSource = LabelSource.All,
      includeLowQuality: Boolean = false,
      votableOnly: Boolean = false
  ): Future[Seq[LabelValidationMetadata]] = {
    val viewer: PanoSource = configService.getPanoSource

    // One query per requested type, run in parallel and shuffled together, so a caller can ask for any subset. An
    // empty request means every type; staticImageryOnly narrows it to the types a static image can support (the
    // landing grid can't pan, so e.g. Signal is out — see staticValidatableLabelTypes). Include useCrops so that
    // labels with expired or non-Google imagery are still included if a local crop exists.
    // With RecentPool the query is ordered newest-first, so findValidLabelsForType's batching draws from the most
    // recent labels and randomize=true shuffles within that recent pool.
    // lazy: a review list spreads across no types at all, so this is the filtered path's to compute.
    lazy val typesToSpread: Set[LabelType] =
      if (labelTypes.isEmpty) {
        if (staticImageryOnly) LabelType.staticValidatableLabelTypes else LabelType.primaryLabelTypes
      } else if (staticImageryOnly) {
        labelTypes.intersect(LabelType.staticValidatableLabelTypes)
      } else {
        // An explicit request is honored as given: Gallery offers Occlusion and Other, which the default mix
        // (primaryLabelTypes) leaves out.
        labelTypes
      }

    if (labelIds.nonEmpty) {
      // Review-list mode (#5444): the caller named the labels, so there is nothing to sample, spread across types or
      // shuffle, and none of the filters above apply — a list that mixes types, or includes already-validated labels,
      // still shows every item. One query, then the same imagery/crop check the filtered path runs, then back into
      // the requested order (the query does not order). Labels this city doesn't have, and labels whose imagery is
      // gone with no crop to fall back on, are simply absent; the controller reports those ids as unavailable so the
      // reviewer can tell a short list from a complete one.
      val requestedOrder: Map[Int, Int] = labelIds.zipWithIndex.toMap
      db.run(labelTable.getGalleryLabelsByIdQuery(viewer, labelIds, userId).result)
        .flatMap(labels => checkImageryInChunks(labels))
        // getOrElse rather than apply: the sort must not be what throws if a caller ever hands this a label the id
        // list doesn't name. Anything unnamed sorts to the end instead of 500ing the page.
        .map(_.sortBy(label => requestedOrder.getOrElse(label.labelId, Int.MaxValue)))
    } else if (typesToSpread.isEmpty) {
      Future.successful(Seq())
    } else {
      order match {
        case GalleryOrder.Sorted(sort) =>
          // Sorted mode (#2705): one query across every selected type, because the order has to be global — the top
          // n of each type merged is not the top n of the union — and so no type spread and no shuffle anywhere.
          // The walk keeps the query's order (randomize = false) and reads past a prefix of dead imagery
          // (walkPastEmpty); the final sort is belt and braces, with the in-memory ordering being the SQL one, so
          // paging (the client excludes what it has loaded and asks for the next ranked labels) neither skips nor
          // repeats at a page boundary.
          findValidLabelsForType(
            (_: Seq[LabelValidationMetadata]) =>
              labelTable.getGalleryLabelsQuery(viewer, typesToSpread, loadedLabelIds, valOptions, regionIds, severity,
                tagsByLabelType, aiValOptions, userId, order, source, includeLowQuality, votableOnly),
            randomize = false,
            useCrops = true,
            n,
            walkPastEmpty = true
          ).map(_.sorted(using sort.ordering))
        case GalleryOrder.Random | GalleryOrder.RecentPool =>
          // Split across types so no one type crowds out a mixed selection, re-spreading a dry type's share over the
          // rest; otherwise a city of mostly one type (Juneau) gets a short page, which the client reads as the last.
          LabelServiceImpl
            .fillAcrossTypes(typesToSpread, n, loadedLabelIds) { (labelType, count, excluded) =>
              findValidLabelsForType(
                (_: Seq[LabelValidationMetadata]) =>
                  labelTable.getGalleryLabelsQuery(
                    viewer,
                    Set(labelType),
                    excluded,
                    valOptions,
                    regionIds,
                    severity,
                    tagsByLabelType.view.filterKeys(_ == labelType).toMap,
                    aiValOptions,
                    userId,
                    order,
                    source,
                    includeLowQuality,
                    votableOnly
                  ),
                randomize = true,
                useCrops = true,
                count
              )
            }
            .map(labels => scala.util.Random.shuffle(labels))
      }
    }
  }

  /**
   * Get n labels for validation, sorted according to priority algorithm, after checking that imagery isn't expired.
   *
   * Starts by querying for n * 5 labels, then checks GSV API to see if each pano_id exists until we find n.
   *
   * @param userId           User ID for the current user.
   * @param n                Number of labels we need to query.
   * @param viewer           The type of pano viewer the labels must have been added on (GSV, Mapillary, etc).
   * @param labelType        Label type of labels requested.
   * @param queues           Queues to draw from, in order; each later queue only tops up what the earlier ones could
   *                         not fill, so a mission is still handed a full set of labels once the queue that should
   *                         serve it runs dry (#2929).
   * @param filter           Expert Validate's user, region, and team filters.
   * @param excludedLabelIds Labels the caller already holds and must not be handed again (#4810).
   * @return                 Seq[LabelValidationMetadata]
   */
  def retrieveLabelListForValidation(
      userId: String,
      n: Int,
      viewer: PanoSource,
      labelType: LabelType,
      queues: Seq[ValidationQueue],
      filter: ValidationLabelFilter,
      unvalidatedOnly: Boolean = false,
      excludedLabelIds: Set[Int] = Set.empty
  ): Future[Seq[LabelValidationMetadata]] = {
    // TODO can we make this and Gallery queries transactions to prevent label dupes?
    def query(queue: ValidationQueue, excluded: Set[Int], excludedFaces: Set[LabelServiceImpl.FaceKey]) =
      labelTable.retrieveLabelListForValidationQuery(
        userId,
        viewer,
        labelType,
        queue,
        configService.getAiTagSuggestionsEnabled,
        filter,
        unvalidatedOnly,
        excluded,
        // An unsided label is a face of its own, and it is already excluded by id.
        excludedFaces.collect { case LabelServiceImpl.FaceKey(edge, Some(side), _) => (edge, side) }
      )

    // Drain the cascade: each queue tops up what the earlier ones left short. The labels held so far — by the client
    // and by every queue before this one — ride along as the walk's accumulator, so each batch's query excludes them
    // (and, for a one-per-face mission, their faces) and the per-batch selector sees the whole mission.
    def drainCascade(
        alreadyFound: Seq[LabelValidationMetadata],
        randomize: Boolean,
        oneLabelPerFace: Boolean,
        heldFaces: Set[LabelServiceImpl.FaceKey]
    ): Future[Seq[LabelValidationMetadata]] = {
      def facesTaken(held: Seq[LabelValidationMetadata]): Set[LabelServiceImpl.FaceKey] =
        if (oneLabelPerFace) heldFaces ++ held.map(LabelServiceImpl.FaceKey.of) else Set.empty
      val selectFromBatch
          : (Seq[LabelValidationMetadata], Seq[LabelValidationMetadata]) => Seq[LabelValidationMetadata] =
        if (oneLabelPerFace) (batch, held) => LabelServiceImpl.spreadAcrossFaces(batch, facesTaken(held))
        else (batch, _) => batch

      queues.foldLeft(Future.successful(alreadyFound)) { (foundSoFar, queue) =>
        foundSoFar.flatMap { found =>
          if (found.size >= n) Future.successful(found)
          else
            findValidLabelsForType(
              (held: Seq[LabelValidationMetadata]) =>
                query(queue, excludedLabelIds ++ held.map(_.labelId), facesTaken(held)),
              randomize,
              useCrops = false,
              n - found.size,
              offset = 0,
              accumulator = found,
              selectFromBatch = selectFromBatch,
              walkPastEmpty = false,
              emptyBatches = 0
            )
        }
      }
    }

    if (labelType != LabelType.NoSidewalk) {
      drainCascade(Seq.empty, randomize = true, oneLabelPerFace = false, Set.empty)
    } else {
      // A NoSidewalk mission holds one label per block face, distinct streets preferred, so a validator sees the city's
      // faces rather than ten labels along one stretch (#5285). The fetch keeps the sampler's order, so "one per face"
      // keeps each face's highest-ranked label. Faces the client already holds (a top-up) count as taken. Only once
      // the whole cascade cannot fill the mission that way does a second pass fall back to more labels from the same
      // faces; that pass re-runs the queue queries, but only in a city whose faces have run out, where they are small.
      for {
        heldFaces <- db
          .run(labelTable.getFacesOfLabels(excludedLabelIds))
          .map(_.map(face => LabelServiceImpl.FaceKey.of(face.streetEdgeId, face.streetSide, face.labelId)).toSet)
        spread <- drainCascade(Seq.empty, randomize = false, oneLabelPerFace = true, heldFaces)
        filled <-
          if (spread.size >= n) Future.successful(spread)
          else drainCascade(spread, randomize = true, oneLabelPerFace = false, Set.empty)
      } yield filled
    }
  }

  /** Starts a fresh walk that keeps every label of each batch; see the full version below. */
  private def findValidLabelsForType[A <: BasicLabelMetadata](
      queryFor: Seq[A] => Query[?, A, Seq],
      randomize: Boolean,
      useCrops: Boolean,
      remaining: Int,
      walkPastEmpty: Boolean = false
  ): Future[Seq[A]] = {
    findValidLabelsForType(
      queryFor,
      randomize,
      useCrops,
      remaining,
      offset = 0,
      accumulator = Seq.empty[A],
      selectFromBatch = (batch: Seq[A], _: Seq[A]) => batch,
      walkPastEmpty = walkPastEmpty,
      emptyBatches = 0
    )
  }

  /**
   * Query labels from the db in batches until we have enough labels that have imagery available. Works recursively.
   * @param queryFor Builds the query for a batch from the labels the walk holds so far, so a query that can exclude
   *                 those rows (and, for NoSidewalk, their block faces) does, and every batch is fresh candidates.
   * @param randomize Whether to randomize the label order or not. When false, what is kept from a batch is its first
   *                  viewable labels *in the query's order*, so a caller's ordering survives the walk.
   * @param useCrops If true, local static crop of pano around the label also works as well as an API call.
   * @param remaining Number of labels remaining to get.
   * @param offset Number of rows to skip; each batch advances it by the number of rows it read.
   * @param accumulator Labels held so far, the caller's included; the result contains them, and each batch's query
   *                    and selector are given them.
   * @param selectFromBatch Narrows a fetched batch (after any shuffle, before the imagery check) given the labels held
   *                        so far; the NoSidewalk one-per-face rule. Runs before the imagery check so that the labels
   *                        it drops cost no provider lookups.
   * @param walkPastEmpty Whether a batch with nothing viewable in it should be walked past rather than end the walk,
   *                      as long as the batch was full and fewer than `MaxEmptyBatches` have been. For a query in a
   *                      fixed order (the sorted Gallery, #2705), whose dead rows sit at the same offsets on every
   *                      request; a `random()` order has no such prefix and gains nothing from walking on.
   * @param emptyBatches How many empty batches this walk has already walked past.
   */
  private def findValidLabelsForType[A <: BasicLabelMetadata](
      queryFor: Seq[A] => Query[?, A, Seq],
      randomize: Boolean,
      useCrops: Boolean,
      remaining: Int,
      offset: Int,
      accumulator: Seq[A],
      selectFromBatch: (Seq[A], Seq[A]) => Seq[A],
      walkPastEmpty: Boolean,
      emptyBatches: Int
  ): Future[Seq[A]] = {
    if (remaining <= 0) {
      Future.successful(accumulator)
    } else {
      val batchSize = remaining * 5 // Get 5x the needed amount, shouldn't need to query again.

      // The query is built against what the walk holds so far, so a caller whose query can exclude those rows never
      // sees them again; the offset still walks past rows an earlier batch read.
      db.run(queryFor(accumulator).drop(offset).take(batchSize).result)
        .flatMap { labels =>
          // Randomize the labels to prevent similar labels in a mission.
          val shuffledLabels: Seq[A] = if (randomize) scala.util.Random.shuffle(labels) else labels
          val selectedLabels: Seq[A] = selectFromBatch(shuffledLabels, accumulator)

          // Check for valid imagery in parallel.
          checkImageryBatch(selectedLabels, useCrops).flatMap { validLabels =>
            // With crops in play the check hands back the crop-backed labels first, and `take` below keeps the first
            // `remaining`. A shuffled batch doesn't care which of its labels those are; a caller that asked for the
            // query's order would otherwise be handed the batch's cropped labels in place of its top-ranked ones,
            // and only notice as the same labels came round again on a later page. So the batch's own order is
            // put back before anything is kept.
            val inBatchOrder: Seq[A] =
              if (randomize) validLabels else LabelServiceImpl.restoreBatchOrder(selectedLabels, validLabels)

            // Skip labels an earlier batch took. The validation query orders by a score containing `random()`, which
            // Postgres re-evaluates per execution, so every batch sees a fresh shuffle and can resurface rows an
            // earlier one covered, whatever the offset. A mission holding the same label twice is what that looks
            // like to the user.
            val alreadyFound: Set[Int] = accumulator.map(_.labelId).toSet
            val newValidLabels: Seq[A] =
              inBatchOrder.filterNot(l => alreadyFound.contains(l.labelId)).take(remaining)

            // A batch that adds nothing new ends the walk: with `random()` in the sort, the next offset is no more
            // likely to, and walking a 48k-label queue fifty rows at a time is the failure mode this guards against.
            // A fixed order is the exception: its dead rows (imagery gone, no crop) sit at the same offsets on every
            // request, since nothing loads them and so nothing excludes them, and ending here would make a prefix of
            // dead rows read as the end of Gallery. That walk goes on while batches are full, under a cap.
            val batchFull: Boolean = labels.size >= batchSize
            val walkOn: Boolean    = walkPastEmpty && batchFull && emptyBatches < LabelServiceImpl.MaxEmptyBatches
            if (newValidLabels.isEmpty && !walkOn) {
              Future.successful(accumulator)
            } else {
              findValidLabelsForType(
                queryFor,
                randomize,
                useCrops,
                remaining - newValidLabels.size,
                // Advance by the rows this batch read. `batchSize` shrinks as `remaining` does, so it can't be
                // multiplied out into an offset.
                offset + labels.size,
                accumulator ++ newValidLabels,
                selectFromBatch,
                walkPastEmpty,
                if (newValidLabels.isEmpty) emptyBatches + 1 else emptyBatches
              )
            }
          }
        }
    }
  }

  /**
   * Runs the review list's imagery check a chunk at a time rather than all at once.
   *
   * `checkImageryBatch` fans a batch out to the provider concurrently (`Future.traverse`), which suits the filtered
   * path's ~15-label batches and not a 500-label review list: that would open up to 500 provider lookups at once,
   * against a quota and a latency budget shared with every other page (`docs/google-cloud.md`). Chunks run one
   * after another, so the peak concurrency is the chunk size whatever the list length. Order is not this method's
   * job — `checkImageryBatch` returns crop-backed labels first — and the caller sorts the result back into the
   * order the list was given.
   *
   * @param labels The labels to check, already narrowed to the requested ids.
   * @return       Those of them whose imagery (or local crop) can actually be shown.
   */
  private def checkImageryInChunks[A <: BasicLabelMetadata](labels: Seq[A]): Future[Seq[A]] = {
    labels.grouped(LabelServiceImpl.ImageryCheckChunkSize).foldLeft(Future.successful(Seq.empty[A])) { (soFar, chunk) =>
      soFar.flatMap(kept => checkImageryBatch(chunk, useCrops = true).map(kept ++ _))
    }
  }

  // Checks each label in a batch for imagery availability. When useCrops is true, labels with a locally-saved crop
  // image are accepted without any imagery lookup; only labels lacking a crop are looked up. When useCrops is false,
  // every label is looked up, and one with a viewable locally-hosted backup passes even when its imagery is gone.
  //
  // This is the gate expired imagery has to clear: LabelTable.imageryViewable screens on pano_data.expired, which a row
  // keeps claiming false until something checks it, so a label whose imagery died arrives here still looking live. The
  // lookup answers from pano_data where that's sound (getReusableImageryStatus) and asks the provider otherwise.
  private def checkImageryBatch[A <: BasicLabelMetadata](labels: Seq[A], useCrops: Boolean): Future[Seq[A]] = {
    // Partition: labels with local crops need no imagery lookup at all; the rest are checked one by one.
    val (withCrop, toCheck) =
      if (useCrops) labels.partition(l => panoDataService.cropExists(l.labelId, l.labelType))
      else (Seq.empty[A], labels)

    // One query up front for the answers we can reuse, so the per-label lookups below skip the provider where they can.
    // Only provider-checked sources have reusable answers, and every batch is single-source (the label queries filter
    // on the viewer's source), so asking about an Infra3d batch would spend a round trip to be told nothing.
    val cacheablePanoIds: Set[String] =
      toCheck.collect { case l if PanoSource.providerCheckedSources.contains(l.panoSource) => l.panoId }.toSet
    panoDataService.getReusableImageryStatus(cacheablePanoIds).flatMap { reusable =>
      def imageryExists(label: A): Future[Option[Boolean]] =
        reusable.get(label.panoId) match {
          case Some(exists) => Future.successful(Some(exists))
          case None         => panoDataService.panoExists(label.panoId, label.panoSource)
        }

      if (useCrops) {
        Future
          .traverse(toCheck) { label =>
            imageryExists(label).map {
              case Some(true) => Some(label)
              case _          => None
            }
          }
          .map(results => withCrop ++ results.flatten)
      } else {
        Future
          .traverse(toCheck) { label =>
            imageryExists(label).flatMap {
              case Some(true) => Future.successful(Some(label))
              // getLocalBackupImage, not backupExists: a file on disk is only usable if pano_data also has the metadata
              // Pannellum needs. Validate has no fallback behind it, so admitting a label we can't render is #4804.
              case _ => panoDataService.getLocalBackupImage(label.panoId).map(_.toOption.map(_ => label))
            }
          }
          .map(_.flatten)
      }
    }
  }

  /**
   * Get the label type to validate. Label types with more work still needing validation have higher priority.
   *
   * The cascade decides both halves of the choice: the first queue in it that can fill a whole mission for some label
   * type is the queue that sets which types are in play and what they are weighted by. So a plain Validate mission is
   * chosen from the types the crowd can still settle, and only falls back to weighing every type equally once no type
   * has a mission's worth of those left (#2929). The mission-length gate is label-based for every type, NoSidewalk
   * included, so a small city with eight faces and forty labels still gets NoSidewalk missions.
   *
   * @param userId            User ID of the current user.
   * @param missionLength     Number of labels for this mission.
   * @param requiredLabelType labelType of the current mission.
   * @param queues            Queues to consider, in order; see `ValidateParams.queueCascade`.
   * @param unvalidatedOnly   Whether the mission is restricted to labels with no decision recorded.
   * @param filter            Expert Validate's filters; only types with labels matching them can be picked.
   */
  def getLabelTypeToValidate(
      userId: String,
      missionLength: Int,
      viewerType: PanoSource,
      requiredLabelType: Option[LabelType],
      queues: Seq[ValidationQueue],
      unvalidatedOnly: Boolean,
      filter: ValidationLabelFilter
  ): Future[Option[LabelType]] = {
    val counts = labelTable.getAvailableValidationsLabelsByType(userId, viewerType, unvalidatedOnly, queues,
      requiredLabelType, filter)
    db.run(counts.map { availValidations =>
      // NoSidewalk competes like any other type; its weight in the lottery is its count of block faces still needing
      // votes rather than its label count (LabelTypeValidationsLeft.weightFor, #5285).
      val candidates: Seq[LabelTypeValidationsLeft] = availValidations
        .filter(x => requiredLabelType.isEmpty || requiredLabelType.contains(x.labelType))
        .filter(x => LabelType.primaryValidateLabelTypes.contains(x.labelType))

      val (queue, typesFiltered) =
        LabelServiceImpl.chooseQueueAndTypes(candidates, queues, missionLength, allowShortMission = !filter.isEmpty)

      if (typesFiltered.length < 2) {
        typesFiltered.map(_.labelType).headOption
      } else {
        // Each label type has at least a 2% chance of being selected. Remaining probability is divvied up
        // proportionally based on how many labels of that type the chosen queue holds.
        val totalWeight: Int                            = typesFiltered.map(_.weightFor(queue)).sum
        val typeProbabilities: Seq[(LabelType, Double)] = typesFiltered.map { t =>
          (t.labelType, 0.02 + (1 - typesFiltered.length * 0.02) * (t.weightFor(queue).toDouble / totalWeight))
        }

        // Get cumulative probabilities.
        val cumulativeProbabilities: Seq[Double] =
          typeProbabilities.scanLeft(0.0) { case (acc, (_, prob)) => acc + prob }.tail

        // Choose a label type proportionally based on the calculated probabilities.
        val random          = Random()
        val (chosenType, _) = typeProbabilities(cumulativeProbabilities.indexWhere(_ > random.nextDouble()))
        Some(chosenType)
      }
    })
  }

  /**
   * The mission a Validate page starts on, resumed or newly created, in the shape the mission-complete response uses.
   * @param labelCount How many labels of a type there must be for that type to be worth a mission.
   */
  def getDataForValidationPages(
      user: SidewalkUserWithRole,
      labelCount: Int,
      validateParams: ValidateParams
  ): Future[ValidationTaskPostReturnValue] = {
    // TODO can this be merged with `getDataForValidatePostRequest`?
    val viewerType: PanoSource = configService.getPanoSource
    getLabelTypeToValidate(user.userId, labelCount, viewerType, validateParams.labelType, validateParams.queueCascade,
      validateParams.unvalidatedOnly, validateParams.labelFilter)
      .flatMap {
        case Some(labelType) =>
          for {
            mission: Mission <- missionService
              .resumeOrCreateNewValidateMission(user.userId, MissionType.Validation, labelType)
              .map(_.get)
            missionProgress: ValidationResultCounts <- db.run(missionTally(mission.missionId))

            // Get list of labels and their metadata for Validate page. Get extra metadata if it's for Expert Validate.
            labelsProgress: Int   = mission.labelsProgress.get
            labelsToValidate: Int = MissionTable.validationMissionLabelsToRetrieve
            labelsToRetrieve: Int = labelsToValidate - labelsProgress
            labelMetadata <- withGoldExample(user, mission.missionId, labelType, labelsToRetrieve, viewerType,
              validateParams) { (n, excluded) =>
              retrieveLabelListForValidation(user.userId, n, viewerType, labelType, validateParams.queueCascade,
                validateParams.labelFilter, validateParams.unvalidatedOnly, excluded)
            }
            adminData <- {
              if (validateParams.adminVersion) getExtraAdminValidateData(labelMetadata.map(_.labelId))
              else Future.successful(Seq.empty[AdminValidationData])
            }
          } yield {
            ValidationTaskPostReturnValue(Some(labelMetadata.nonEmpty), Some(mission), labelMetadata, adminData,
              Some(missionProgress))
          }
        case None => Future.successful(ValidationTaskPostReturnValue(Some(false), None, Seq.empty, Seq.empty, None))
      }
  }

  /**
   * Get replacement labels for a Validate mission that ran out of them mid-mission.
   *
   * Validate is handed exactly as many labels as its mission still needs, so a label it turns out not to be able to
   * render (#4810) would otherwise leave the mission unfinishable. This tops the queue back up.
   *
   * @param user             The user validating.
   * @param labelType        Label type of the mission being topped up.
   * @param labelsNeeded     How many labels the client is short, capped at a full mission's worth.
   * @param excludedLabelIds Every label the client already holds, so it can't be handed one back.
   * @param validateParams   The page's filters, so a topped-up label matches what the rest of the mission is.
   * @return                 (labelList, adminData) — adminData empty unless this is Expert Validate.
   */
  def getMoreLabelsToValidate(
      user: SidewalkUserWithRole,
      labelType: LabelType,
      labelsNeeded: Int,
      excludedLabelIds: Set[Int],
      validateParams: ValidateParams
  ): Future[(Seq[LabelValidationMetadata], Seq[AdminValidationData])] = {
    val viewerType: PanoSource = configService.getPanoSource
    val nToRetrieve: Int       = labelsNeeded.min(MissionTable.validationMissionLabelsToRetrieve)
    if (nToRetrieve < 1) {
      Future.successful((Seq.empty[LabelValidationMetadata], Seq.empty[AdminValidationData]))
    } else {
      for {
        labelList <- retrieveLabelListForValidation(user.userId, nToRetrieve, viewerType, labelType,
          validateParams.queueCascade, validateParams.labelFilter, validateParams.unvalidatedOnly, excludedLabelIds)
        adminData <- {
          if (validateParams.adminVersion) getExtraAdminValidateData(labelList.map(_.labelId))
          else Future.successful(Seq.empty[AdminValidationData])
        }
      } yield (labelList, adminData)
    }
  }

  /**
   * Get the data needed by the Validate POST endpoints.
   * @return Future[(mission, missionProgress, labelList, adminData)]
   */
  def getDataForValidatePostRequest(
      user: SidewalkUserWithRole,
      missionProgress: Option[ValidationMissionProgress],
      validateParams: ValidateParams
  ): Future[ValidationTaskPostReturnValue] = {
    // TODO can this be merged with `getDataForValidationPages`?
    val viewerType: PanoSource = configService.getPanoSource
    val labelsToRetrieve: Int  = MissionTable.validationMissionLabelsToRetrieve
    (for {
      nextMissionLabelType <- {
        if (missionProgress.exists(_.completed))
          getLabelTypeToValidate(user.userId, labelsToRetrieve, viewerType, validateParams.labelType,
            validateParams.queueCascade, validateParams.unvalidatedOnly, validateParams.labelFilter)
        else Future.successful(Option.empty[LabelType])
      }
    } yield {
      (missionProgress, nextMissionLabelType) match {
        case (Some(missionProgress), Some(nextMissionLabelType)) =>
          for {
            newMission: Option[Mission] <- missionService.updateMissionTableValidate(
              user,
              missionProgress,
              Some(nextMissionLabelType)
            )
            labelList: Seq[LabelValidationMetadata] <- {
              val fetch = (n: Int, excluded: Set[Int]) =>
                retrieveLabelListForValidation(user.userId, n, viewerType, nextMissionLabelType,
                  validateParams.queueCascade, validateParams.labelFilter, validateParams.unvalidatedOnly, excluded)
              newMission match {
                case Some(m) =>
                  withGoldExample(user, m.missionId, nextMissionLabelType, labelsToRetrieve, viewerType,
                    validateParams)(fetch)
                case None => fetch(labelsToRetrieve, Set.empty)
              }
            }
            adminData <- {
              if (validateParams.adminVersion) getExtraAdminValidateData(labelList.map(_.labelId))
              else Future.successful(Seq.empty[AdminValidationData])
            }
            // This could be written more simply using traverse from cats or scalaz.
            progress: Option[ValidationResultCounts] <- Future
              .successful(newMission)
              .flatMap(
                _.fold(
                  Future.successful(None: Option[ValidationResultCounts])
                )(m => db.run(missionTally(m.missionId)).map(Some(_)))
              )
          } yield {
            ValidationTaskPostReturnValue(Some(labelList.nonEmpty), newMission, labelList, adminData, progress)
          }
        case (Some(missionProgress), None) =>
          for {
            _ <- missionService.updateMissionTableValidate(user, missionProgress, None)
          } yield {
            // No more validation missions available.
            if (missionProgress.completed) {
              ValidationTaskPostReturnValue(None, None, Seq.empty, Seq.empty, None)
            } else {
              // Validation mission is still in progress.
              ValidationTaskPostReturnValue(Some(true), None, Seq.empty, Seq.empty, None)
            }
          }
        case _ =>
          // We aren't submitting mission progress (no validations).
          Future.successful(ValidationTaskPostReturnValue(None, None, Seq.empty, Seq.empty, None))
      }
    }).flatMap(identity) // Flatten the Future[Future[T]] to Future[T].
  }

  /**
   * Get the most recent validated labels for a user (with valid GSV imagery), grouped by label type.
   * @param userId User ID of the user to get labels for.
   * @param labelTypes Set of label types to get labels for.
   * @param nPerType Labels to get per label type; kept within 1 to [[LabelServiceImpl.MaxMistakesPerType]].
   */
  def getRecentValidatedLabelsForUser(
      userId: String,
      labelTypes: Set[LabelType],
      nPerType: Int
  ): Future[Map[LabelType, Seq[LabelMetadataUserDash]]] = {
    // Get labels for each type in parallel.
    Future
      .sequence(labelTypes.map { labelType =>
        findValidLabelsForType(
          (_: Seq[LabelMetadataUserDash]) => labelTable.getValidatedLabelsForUserQuery(userId, labelType),
          randomize = false,
          useCrops = true,
          LabelServiceImpl.clampMistakesPerType(nPerType)
        )
          .map(labels => (labelType, labels))
      })
      .map(_.toMap)
  }

  def recordMistakeVote(labelId: Int, userId: String, agrees: Boolean): Future[Boolean] =
    db.run(labelTable.recordMistakeVote(labelId, userId, agrees))

  def recordMistakeNote(labelId: Int, userId: String, comment: Option[String]): Future[Boolean] =
    db.run(labelTable.recordMistakeNote(labelId, userId, comment))

  /**
   * Gets the labels a user already placed where they are about to explore, for Explore to redraw.
   *
   * @param regionId    The region the Explore page is in.
   * @param userRouteId The route walk the user is on, if any. Its route may leave that region (#3488), so its
   *                    labels are gathered from every region it runs through.
   */
  def getLabelsToResume(regionId: Int, userRouteId: Option[Int], userId: String): Future[Seq[ResumeLabelMetadata]] =
    db.run(for {
      walkRegionIds: Seq[Int] <- userRouteId.map(userRouteTable.getRegionIds).getOrElse(DBIO.successful(Seq.empty[Int]))
      labels                  <- labelTable.getLabelsFromUserInRegions((regionId +: walkRegionIds).distinct, userId)
    } yield labels)

  /**
   * Insert a new label into the database. Also inserts an initial entry into the label_history table.
   * @param label Label to insert.
   * @return Label ID of the newly inserted label.
   */
  def insertLabel(label: Label): DBIO[Int] = {
    for {
      cleanTags: Seq[String] <- cleanTagList(label.tags, label.labelType)
      // An unrated type never carries a severity, whatever the client sent (the DB rejects one).
      clean: Label = label.copy(tags = cleanTags.toList, severity = severityFor(label.labelType, label.severity))
      labelId: Int <- (labelTable.labelsUnfiltered returning labelTable.labelsUnfiltered.map(_.labelId)) += clean

      // Add a corresponding entry to the label_history table.
      _ <- labelHistoryTable.insert(
        LabelHistory(0, labelId, clean.labelType, clean.severity, clean.tags, clean.userId, clean.timeCreated,
          UiSource.Explore, None)
      )
    } yield {
      labelId
    }
  }

}
