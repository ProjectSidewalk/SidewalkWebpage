package models.report

import controllers.helper.ControllerUtils
import models.label.LabelType
import models.region.NamedRegionCompletion
import models.utils.CommonUtils
import play.api.i18n.Messages
import play.api.libs.json.{JsObject, JsString, JsValue, Json}
import play.api.mvc.RequestHeader
import service.{AccessScoreCalculator, AccessScoreSpotlight, AccessScoreWeights, AccessScores, ReportService}

import java.time.{LocalDate, OffsetDateTime}

/**
 * The data-quality figures beside a neighborhood on the city reports page (#6041), from the same tally its report's
 * coverage folds ([[CoverageTally]]), so a row and the report it opens agree.
 *
 * @param observations      Counted labels in the region
 * @param reviewedPercent   The share of them at least one person voted on, whole percent; None with no labels
 * @param lastObservation   The date of the latest
 * @param medianImageryYear The upper median capture year, as the report states it
 * @param labelers          Distinct people behind them
 * @param observationsPerKm Labels per explored kilometer, not per kilometer of street, so a half-explored region isn't
 *                          read as sparsely labeled; None with nothing explored
 */
case class RegionQuality(
    observations: Int,
    reviewedPercent: Option[Int],
    lastObservation: Option[LocalDate],
    medianImageryYear: Option[Int],
    labelers: Int,
    observationsPerKm: Option[Double]
)

object RegionQuality {

  /**
   * @param tally         The region's counted labels, folded
   * @param auditedMeters How much of its street length has been explored
   * @return Its figures.
   */
  def from(tally: CoverageTally, auditedMeters: Double): RegionQuality = RegionQuality(
    observations = tally.observations,
    reviewedPercent =
      Option.when(tally.observations > 0)(math.round(100.0 * tally.reviewed / tally.observations).toInt),
    lastObservation = tally.lastObservation,
    medianImageryYear = tally.medianImageryYear,
    labelers = tally.labelers.size,
    observationsPerKm = Option.when(auditedMeters > 0)(tally.observations / (auditedMeters / 1000))
  )
}

/**
 * Every region's counted labels, folded, and when the city-wide pass that folded them finished. The page states that
 * time, since the tally is cached for hours and can be older than the page around it.
 *
 * @param byRegion  Each region's tally, by region id; a region with no counted label has none
 * @param countedAt When the pass finished
 */
case class CityTallies(byRegion: Map[Int, CoverageTally], countedAt: OffsetDateTime)

/**
 * One neighborhood's row on the city reports page.
 *
 * @param score          The neighborhood report's own score: [[NeighborhoodScore.from]] over the region's streets in the
 *                       city's published scores, so the two pages can't print different numbers
 * @param hasStreets     Whether it has any street length; one with none is vacuously "complete", which would otherwise
 *                       read as 100% explored
 * @param completionRate Its explored share of street length, as AccessScore reads it
 * @param contributions  Each scored type's signed mean term per explored street ([[ReportService.contributions]]), the
 *                       numbers behind the AccessScore tool's bars, and grade's under [[CityReport.GradeKey]] where it
 *                       costs anything; empty with no explored street, or while the city's scores are still being
 *                       computed
 * @param topTypes       Up to two types whose terms lower the score most, worst first
 * @param helpExplore    Whether to ask for help exploring it: it has streets and, as far as the published scores say, no
 *                       score yet. False while those scores are still being computed, since nobody knows yet
 * @param quality        Its data-quality figures, or None while the city's labels are still being tallied
 */
case class CityReportRow(
    regionId: Int,
    name: String,
    slug: String,
    score: NeighborhoodScore,
    hasStreets: Boolean,
    completionRate: Double,
    auditedMeters: Double,
    totalMeters: Double,
    contributions: Map[String, Double],
    topTypes: Seq[String],
    helpExplore: Boolean,
    quality: Option[RegionQuality]
) {
  def scored: Boolean = score.score.isDefined

  /** Explored but not yet scored: its bar shows what has been found so far, and says it may change. */
  def provisional: Boolean = !scored && contributions.nonEmpty

  /** @return The types that lower the score, each with how much (a positive size), most first. */
  def causes: Seq[(String, Double)] = CityReport.causesOf(contributions)

  /** @return The length its bar would have before any scale: the sum of its causes. */
  def causeTotal: Double = causes.map(_._2).sum

  /** @return How much more street must be explored before it can be scored; 0 once it can. */
  def metersToFloor: Double = math.max(0.0, AccessScoreSpotlight.MinRegionCompletion * totalMeters - auditedMeters)
}

/**
 * The city reports page (#6041): every neighborhood, how it scores and why, and how much data is behind it. Built as
 * pure code from what [[ReportService.cityReport]] reads.
 *
 * @param rows                 Scored neighborhoods lowest first, then unscored ones most explored first, then those with
 *                             no streets; the table's order before anyone sorts it
 * @param minCompletionPercent The explored share a neighborhood needs before it is scored, whole percent
 * @param scoresReady          False while the city's AccessScores are being computed for the first time since a deploy
 * @param qualityCountedAt     When the labels behind the quality figures were tallied, or None while they are being
 *                             tallied for the first time
 * @param weights              What the scores were computed under: the engine's own, or without grade
 * @param hasGrade             Whether grade lowers any published score, so leaving it out changes something
 */
case class CityReport(
    rows: Seq[CityReportRow],
    generatedAt: OffsetDateTime,
    minCompletionPercent: Int,
    scoresReady: Boolean,
    qualityCountedAt: Option[OffsetDateTime],
    weights: AccessScoreWeights = AccessScoreWeights.Default,
    hasGrade: Boolean = false
) {

  /** @return False while the city's labels are being tallied for the first time. */
  def qualityReady: Boolean = qualityCountedAt.isDefined

  /** @return The neighborhood the page opens on: the lowest-scoring one, or the most explored when none is scored. */
  def selected: Option[CityReportRow] = rows.headOption

  def scoredRows: Seq[CityReportRow] = rows.filter(_.scored)

  /**
   * What a full-width bar stands for, so every bar is drawn on one scale. Taken from the scored rows: a provisional
   * row's mean is over however few streets are explored, so one barely explored neighborhood could otherwise shrink
   * every scored row's bar. Only when no scored row has a cause do the provisional rows set it.
   *
   * @return The scale, or 0 when no row has a cause.
   */
  lazy val barScale: Double = {
    def largest(of: Seq[CityReportRow]) = of.map(_.causeTotal).filter(_ > 0).maxOption
    largest(scoredRows).orElse(largest(rows)).getOrElse(0.0)
  }

  /**
   * @return Each of the row's causes with its share of a full-width bar, largest first. A provisional row past the
   *         scale is shrunk to fill the bar exactly, keeping its mix, rather than being cut off at the edge.
   */
  def barShares(row: CityReportRow): Seq[(String, Double)] =
    if (barScale <= 0) row.causes.map { case (t, _) => t -> 0.0 }
    else {
      val fit = math.min(1.0, barScale / row.causeTotal)
      row.causes.map { case (t, v) => t -> v / barScale * fit }
    }

  /**
   * The typical scored neighborhood, as a reference for "what good looks like": the median across scored
   * neighborhoods, so one extreme neighborhood can't drag it. A neighborhood with none of a problem counts as 0 for it.
   *
   * @return Each type that lowers the typical neighborhood's score, with that median's share of a full-width bar.
   */
  lazy val typeMedians: Map[String, Double] =
    if (scoredRows.isEmpty || barScale <= 0) Map.empty
    else
      CityReport.BarTypes.flatMap { t =>
        val median = CityReport.median(scoredRows.map(_.causes.toMap.getOrElse(t, 0.0)))
        Option.when(median > 0)(t -> math.min(1.0, median / barScale))
      }.toMap

  /** @return The median score across scored neighborhoods, 0 to 1, or None with none scored. */
  lazy val medianScore: Option[Double] =
    Option.when(scoredRows.nonEmpty)(CityReport.median(scoredRows.flatMap(_.score.score)))

  /**
   * The neighborhood's bars in its profile: one per type that lowers its score, largest first, then each other type
   * that lowers the typical neighborhood's, at zero, so a neighborhood free of a common problem shows that too. None
   * for a neighborhood with nothing explored.
   *
   * A provisional neighborhood gets its own bars only, with no median to read them against: it hasn't explored enough
   * for a missing problem to mean it has none, and its drawn bars may be shrunk to fit ([[barShares]]).
   *
   * @return Each bar.
   */
  def panelBars(row: CityReportRow): Seq[PanelBar] =
    if (row.contributions.isEmpty) Seq.empty
    else if (row.provisional) barShares(row).map { case (t, share) => PanelBar(t, share, None, None) }
    else {
      val own    = barShares(row)
      val others = CityReport.BarTypes.filter(t => typeMedians.contains(t) && !own.exists(_._1 == t))
      val raw    = row.causes.toMap
      (own ++ others.map(_ -> 0.0)).map { case (t, share) =>
        // Compared unfitted, on the median's own scale, whatever the drawn bar was fitted to.
        val unfitted = raw.get(t).fold(0.0)(v => math.min(1.0, v / barScale))
        PanelBar(t, share, typeMedians.get(t), typeMedians.get(t).map(PanelBar.compare(unfitted, _)))
      }
    }
}

/**
 * One bar in a neighborhood's profile on the city reports page.
 *
 * @param labelType Its type
 * @param share     Its length, as a share of a full-width bar
 * @param median    Where the typical scored neighborhood's bar would end, on the same scale; None when the typical
 *                  neighborhood has none of this problem
 * @param compare   How it compares with that: "above" (worse), "below" (better) or "same"
 */
case class PanelBar(labelType: String, share: Double, median: Option[Double], compare: Option[String])

object PanelBar {

  /** How close to the median, as a share of a full bar, still reads as "about the same": a few pixels either way. */
  val SameBand = 0.03

  /** @return "above", "below" or "same", as a bar of this share compares with the median's. */
  def compare(share: Double, median: Double): String =
    if (math.abs(share - median) <= SameBand) "same" else if (share > median) "above" else "below"
}

object CityReport {

  /**
   * Grade's key among a row's causes. Not a label type: it comes from an elevation model, so its bar is colored and
   * named here rather than by the label types' tables.
   */
  val GradeKey: String = "Grade"

  /** Every cause a bar can show, in the order ties break: the scored label types, then grade. */
  val BarTypes: Seq[String] = AccessScoreCalculator.orderedScoredTypes :+ GradeKey

  /**
   * @param regions     Every live region, as (id, name)
   * @param slugs       Each region's report address; a region without one is left out, so every row links to a report
   * @param completions Each region's explored and total distance
   * @param published   The city's published AccessScores, or None while they are still being computed
   * @param tallies     The city's counted labels, folded by region, or None while they are still being tallied
   * @param weights     What to score under: the engine's own, or without grade
   * @return The page.
   */
  def build(
      regions: Seq[(Int, String)],
      slugs: Map[Int, String],
      completions: Seq[NamedRegionCompletion],
      published: Option[AccessScores],
      tallies: Option[CityTallies],
      generatedAt: OffsetDateTime,
      weights: AccessScoreWeights = AccessScoreWeights.Default
  ): CityReport = {
    val scores         = published.map(AccessScoreWeights.reweight(_, weights))
    val completionById = completions.map(c => c.regionId -> c).toMap
    // Grouped once rather than filtered per region: a large city has thousands of streets and a hundred regions.
    val streetsByRegion   = scores.fold(Map.empty)(_.streets.groupBy(_.regionId))
    val crossingsByRegion =
      scores.fold(Map.empty)(_.intersections.flatMap(i => i.regionId.map(_ -> i)).groupMap(_._1)(_._2))
    val rows = regions.collect {
      case (id, name) if slugs.contains(id) =>
        val completion    = completionById.get(id)
        val audited       = completion.fold(0.0)(_.auditedDistance)
        val total         = completion.fold(0.0)(_.totalDistance)
        val streets       = streetsByRegion.getOrElse(id, Seq.empty)
        val contributions =
          if (!streets.exists(_.auditCount > 0)) Map.empty[String, Double]
          else
            ReportService.contributions(streets, crossingsByRegion.getOrElse(id, Seq.empty), id) ++
              gradeTerm(streets).map(GradeKey -> _)
        val score = NeighborhoodScore.from(streets, AccessScoreSpotlight.completionRate(completion))
        CityReportRow(
          regionId = id,
          name = name,
          slug = slugs(id),
          score = score,
          hasStreets = total > 0,
          completionRate = AccessScoreSpotlight.completionRate(completion),
          auditedMeters = audited,
          totalMeters = total,
          contributions = contributions,
          topTypes = causesOf(contributions).take(2).map(_._1),
          // Not past the floor: a region explored that far but without a score (its streets lie outside the scores, say)
          // would not be scored by more exploring.
          helpExplore = scores.isDefined && total > 0 && score.score.isEmpty &&
            !AccessScoreSpotlight.completionQualifies(AccessScoreSpotlight.completionRate(completion)),
          quality = tallies.map(t => RegionQuality.from(t.byRegion.getOrElse(id, CoverageTally.empty), audited))
        )
    }
    CityReport(
      rows = order(rows),
      generatedAt = generatedAt,
      minCompletionPercent = math.round(AccessScoreSpotlight.MinRegionCompletion * 100).toInt,
      scoresReady = scores.isDefined,
      qualityCountedAt = tallies.map(_.countedAt),
      weights = weights,
      // From the published scores, so the switch stays while grade is off: there, every slope term is 0. A gradient row
      // alone isn't enough, as an approximate one takes no part unless the engine is told to include it.
      hasGrade = published.exists(_.streets.exists(_.slopeTerm < 0))
    )
  }

  /**
   * Grade's mean term per explored street, on the label types' scale: it sits in the same pre-sigmoid sum
   * ([[AccessScoreCalculator.segmentScoreWithSlope]]), so its bar is comparable with theirs.
   *
   * @return The term, or None where grade costs nothing (none sampled, or left out).
   */
  private def gradeTerm(streets: Seq[models.api.StreetAccessScoreForApi]): Option[Double] = {
    val explored = streets.filter(_.auditCount > 0)
    Option.when(explored.nonEmpty)(explored.map(_.slopeTerm).sum / explored.size).filter(_ < 0)
  }

  /** @return Scored rows lowest first, then unscored ones most explored first, then those with no streets. */
  private def order(rows: Seq[CityReportRow]): Seq[CityReportRow] = {
    val (scored, unscored)     = rows.partition(_.scored)
    val (streeted, streetless) = unscored.partition(_.hasStreets)
    scored.sortBy(r => (r.score.score.getOrElse(0.0), r.name)) ++
      streeted.sortBy(r => (-r.completionRate, r.name)) ++
      streetless.sortBy(_.name)
  }

  /** @return The middle value, or the mean of the middle two; 0 for none. */
  def median(values: Seq[Double]): Double =
    if (values.isEmpty) 0.0
    else {
      val sorted = values.sorted
      val mid    = sorted.size / 2
      if (sorted.size % 2 == 1) sorted(mid) else (sorted(mid - 1) + sorted(mid)) / 2
    }

  /**
   * @param contributions Signed terms by type
   * @return The negative ones as positive sizes, largest first; a tie keeps the canonical type order.
   */
  def causesOf(contributions: Map[String, Double]): Seq[(String, Double)] =
    contributions.toSeq
      .filter(_._2 < 0)
      .sortBy { case (t, v) => (v, BarTypes.indexOf(t)) }
      .map { case (t, v) => t -> -v }
}

/**
 * The words and numbers the city reports page prints, shared by its server-rendered table and the data its panel is
 * redrawn from, so a neighborhood reads the same in both.
 */
object CityReportFormat {

  /** @return A scored type's name as the rest of the site shows it, or grade's. */
  def typeName(labelType: String)(using messages: Messages): String =
    if (labelType == CityReport.GradeKey) messages("report.city.grade")
    else messages(LabelType.withName(labelType).nameKey)

  /**
   * The one sentence beside a neighborhood that says why it scores as it does.
   *
   * @param scoresReady Whether the city's scores are known yet
   * @return The sentence.
   */
  def why(row: CityReportRow, scoresReady: Boolean)(using messages: Messages): String = {
    val names = row.topTypes.map(typeName)
    if (!scoresReady) messages("report.city.why.computing")
    else if (!row.hasStreets) messages("report.city.why.nostreets")
    else if (row.contributions.isEmpty) {
      // No explored street in the scores. Usually nothing is explored; when some is, it was not scored, and saying
      // "not explored" beside a share explored would contradict the row.
      if (row.score.percentExplored == 0) messages("report.city.why.unexplored")
      else messages("report.city.why.sofar.none", row.score.percentExplored)
    } else if (row.scored) names match {
      case Seq(a, b) => messages("report.city.why.two", a, b)
      case Seq(a)    => messages("report.city.why.one", a)
      case _         => messages("report.city.why.none")
    }
    else
      names match {
        case Seq(a, b) => messages("report.city.why.sofar.two", row.score.percentExplored, a, b)
        case Seq(a)    => messages("report.city.why.sofar.one", row.score.percentExplored, a)
        case _         => messages("report.city.why.sofar.none", row.score.percentExplored)
      }
  }

  /** @return A distance in the reader's units, to a tenth, with its unit. */
  def distance(meters: Double)(using request: RequestHeader, messages: Messages): String =
    s"${ReportFormat.oneDecimal(inUnits(meters))} ${ControllerUtils.distanceUnitWords.abbr}"

  /**
   * How much more of an unscored neighborhood must be explored before it is scored, rounded up to a tenth so a few
   * meters short never reads as "0.0 to go".
   *
   * @return The phrase, or None once nothing more is needed (or there is nothing to explore).
   */
  def toGo(row: CityReportRow)(using request: RequestHeader, messages: Messages): Option[String] =
    Option.when(row.hasStreets && !row.scored && row.metersToFloor > 0) {
      val tenths = math.max(0.1, math.ceil(inUnits(row.metersToFloor) * 10 - 1e-9) / 10)
      messages("report.city.togo", s"${ReportFormat.oneDecimal(tenths)} ${ControllerUtils.distanceUnitWords.abbr}")
    }

  /** @return Meters in the reader's units: kilometers or miles. */
  private def inUnits(meters: Double)(using request: RequestHeader, messages: Messages): Double =
    if (ControllerUtils.isMetric) meters / 1000 else meters * CommonUtils.METERS_TO_MILES

  /** @return Observations per explored kilometer or mile, as the reader's units have it. */
  def density(quality: RegionQuality)(using request: RequestHeader, messages: Messages): Option[Double] =
    quality.observationsPerKm.map { perKm =>
      if (ControllerUtils.isMetric) perKm else perKm / (1000 * CommonUtils.METERS_TO_MILES)
    }

  /**
   * @return A month and year, as the report dates an observation, in the language's own order and form ("Oct 2026",
   *         "2026年10月"), which a fixed pattern would get wrong outside the languages it reads right in.
   */
  def month(date: LocalDate)(using messages: Messages): String =
    date.format(java.time.format.DateTimeFormatter.ofLocalizedPattern("yMMM").withLocale(messages.lang.toLocale))

  /** @return The explored share, whole percent, as the score's floor compares it. */
  def explored(row: CityReportRow)(using messages: Messages): String =
    messages("report.city.percent", row.score.percentExplored)

  /** @return The hover on a row's explored bar: its share, and where the tick on it says scoring starts. */
  def exploredTip(row: CityReportRow, report: CityReport)(using messages: Messages): String =
    messages("report.city.tip.explored.bar", explored(row), report.minCompletionPercent)

  /** @return How a profile bar compares with the city median, in words. */
  def compare(bar: PanelBar)(using messages: Messages): Option[String] =
    bar.compare.map(c => messages(s"report.city.median.$c"))

  /** @return The hover on a profile bar's median tick: what the tick is, and how this bar compares with it. */
  def tickTip(bar: PanelBar)(using messages: Messages): Option[String] =
    bar.compare.map(c => messages(s"report.city.median.tick.$c"))

  /** @return The city's median score in words, or None with none scored. */
  def medianScore(report: CityReport)(using messages: Messages): Option[String] =
    report.medianScore.map(s => messages("report.city.median.score", ReportFormat.score(s)))

  /** @return The hover on each of the profile's facts, by the key the panel names it with. */
  def factTips(report: CityReport)(using request: RequestHeader, messages: Messages): Seq[(String, String)] = Seq(
    "explored"     -> messages("report.city.tip.explored", report.minCompletionPercent),
    "reviewed"     -> messages("report.city.tip.reviewed"),
    "latest"       -> messages("report.city.tip.latest"),
    "imagery"      -> messages("report.city.tip.imagery"),
    "labelers"     -> messages("report.city.tip.labelers"),
    "observations" -> messages("report.city.tip.density", ControllerUtils.distanceUnitWords.abbr),
    "streets"      -> messages("report.city.tip.streets")
  )
}

/** What the city reports page's map, table and panel are drawn from in the browser. */
object CityReportClientData {

  /**
   * @param basemap The city's tile archive and glyphs, as [[controllers.BasemapController.pageData]] gives them
   * @return The page's `#reports-data`: each row's raw values, to sort and color by, and its words and bars, to redraw
   *         the panel with, plus each scored type's name, the city's median score and the hover on each fact.
   */
  def toJson(report: CityReport, basemap: JsObject)(using request: RequestHeader, messages: Messages): JsValue =
    Json.obj(
      "basemap"      -> basemap,
      "scoresReady"  -> report.scoresReady,
      "qualityReady" -> report.qualityReady,
      "selected"     -> report.selected.map(_.regionId),
      "typeNames"    -> JsObject(CityReport.BarTypes.map(t => t -> JsString(CityReportFormat.typeName(t)))),
      "gradeKey"     -> CityReport.GradeKey,
      "medianScore"  -> CityReportFormat.medianScore(report),
      "tips"         -> JsObject(CityReportFormat.factTips(report).map { case (k, v) => k -> JsString(v) }),
      "rows"         -> report.rows.map { row =>
        val quality = row.quality
        Json.obj(
          "id"          -> row.regionId,
          "name"        -> row.name,
          "report"      -> ReportLinks.report(row.slug, report.weights),
          "explore"     -> Option.when(row.helpExplore)(ReportLinks.explore(row.regionId)),
          "scored"      -> row.scored,
          "provisional" -> row.provisional,
          "hasStreets"  -> row.hasStreets,
          "score"       -> row.score.score,
          // None with no streets, where AccessScore's vacuous 1.0 would sort it first by Explored.
          "completion" -> Option.when(row.hasStreets)(row.completionRate),
          "topType"    -> row.topTypes.headOption,
          "bars"       -> report.panelBars(row).map { bar =>
            Json.obj(
              "type"    -> bar.labelType,
              "share"   -> bar.share,
              "median"  -> bar.median,
              "compare" -> CityReportFormat.compare(bar),
              "tickTip" -> CityReportFormat.tickTip(bar)
            )
          },
          "reviewed" -> quality.flatMap(_.reviewedPercent),
          "latest"   -> quality.flatMap(_.lastObservation).map(_.toString),
          "imagery"  -> quality.flatMap(_.medianImageryYear),
          "labelers" -> quality.map(_.labelers),
          "density"  -> quality.flatMap(CityReportFormat.density),
          "text"     -> Json.obj(
            "score"    -> row.score.score.map(ReportFormat.score),
            "why"      -> CityReportFormat.why(row, report.scoresReady),
            "explored" -> Option.when(row.hasStreets)(CityReportFormat.explored(row)),
            "toGo"     -> CityReportFormat.toGo(row),
            "reviewed" -> quality.flatMap(_.reviewedPercent).map(p => messages("report.city.reviewed.value", p)),
            "latest"   -> quality.flatMap(_.lastObservation).map(CityReportFormat.month),
            "imagery"  -> quality.flatMap(_.medianImageryYear).map(_.toString),
            "labelers" -> quality.map(_.labelers.toString),
            "density"  -> quality
              .flatMap(CityReportFormat.density)
              .map(d =>
                messages(
                  "report.city.density.value",
                  ReportFormat.oneDecimal(d),
                  ControllerUtils.distanceUnitWords.abbr
                )
              ),
            "streets" -> Option.when(row.hasStreets)(CityReportFormat.distance(row.totalMeters))
          )
        )
      }
    )
}
