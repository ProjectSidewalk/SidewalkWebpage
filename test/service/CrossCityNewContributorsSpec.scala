package service

import util.SidewalkSpec

import java.time.{OffsetDateTime, ZoneOffset}

/**
 * Pure tests for the "New contributors" merge on the Across Cities page (#6194): one row per person across cities,
 * window membership from the prior-work sets, and a stable, capped order.
 */
class CrossCityNewContributorsSpec extends SidewalkSpec {

  private val now = OffsetDateTime.of(2026, 12, 16, 12, 0, 0, 0, ZoneOffset.UTC)

  private def row(
      userId: String,
      labels: Int,
      validations: Int,
      firstDaysAgo: Int,
      visitDaysAgo: Int = 40,
      signedUpDaysAgo: Option[Int] = None,
      role: String = "Registered"
  ): NewContributorCityRow = NewContributorCityRow(
    userId = userId,
    username = s"name-$userId",
    role = role,
    signedUpAt = signedUpDaysAgo.map(d => now.minusDays(d)),
    firstVisitAt = now.minusDays(visitDaysAgo),
    firstAt = now.minusDays(firstDaysAgo),
    labels = labels,
    validations = validations
  )

  private def build(
      rows: Seq[(String, NewContributorCityRow)],
      before30d: Set[String] = Set.empty,
      before7d: Set[String] = Set.empty,
      limit: Int = ConfigService.NewContributorLimit
  ): CrossCityNewContributors = {
    // One prior-work row per flagged user, as a city's probe would report them.
    val prior = (before30d ++ before7d).toSeq.map(id => PriorWork(id, before30d.contains(id), before7d.contains(id)))
    ConfigService.newContributors(rows, prior, now, limit)
  }

  "ConfigService.newContributors" should {
    "merge a person's cities into one row, counts summed and the first contribution the earliest" in {
      val result = build(Seq("seattle" -> row("ann", 4, 1, firstDaysAgo = 2), "chicago" -> row("ann", 10, 0, 5)))
      result.past30Days.contributors.map(_.userId) mustBe Seq("ann")
      val ann = result.past30Days.contributors.head
      ann.labels mustBe 14
      ann.validations mustBe 1
      ann.firstAt mustBe now.minusDays(5)
      // Busiest city first, so the first link is where most of their work is.
      ann.cities.map(_.cityId) mustBe Seq("chicago", "seattle")
      ann.cities.map(_.firstAt) mustBe Seq(now.minusDays(5), now.minusDays(2))
    }

    "keep a first contribution from before a window out of it, even with no prior work reported" in {
      // A city skipped in the prior-work round reports nothing, so the window has to hold on its own.
      val result = build(Seq("seattle" -> row("old", 3, 0, firstDaysAgo = 15)))
      result.past7Days.contributors mustBe empty
      result.past30Days.contributors.map(_.userId) mustBe Seq("old")
    }

    "hold the 7-day edge at seven days, not some wider margin" in {
      val result = build(Seq("seattle" -> row("eight", 3, 0, firstDaysAgo = 8), "chicago" -> row("six", 1, 0, 6)))
      result.past7Days.contributors.map(_.userId) mustBe Seq("six")
      result.past30Days.contributors.map(_.userId) mustBe Seq("eight", "six")
    }

    "treat work from before 30 days ago as before 7 days ago too, even if a row only says the former" in {
      val prior  = Seq(PriorWork("odd", before30d = true, before7d = false))
      val result = ConfigService.newContributors(Seq("seattle" -> row("odd", 3, 0, 2)), prior, now, 10)
      result.past7Days.contributors mustBe empty
      result.past30Days.contributors mustBe empty
    }

    "read prior work from any city's rows: flagged in one city is flagged everywhere" in {
      val rows   = Seq("seattle" -> row("ann", 1, 0, 2), "chicago" -> row("ann", 1, 0, 2))
      val prior  = Seq(PriorWork("ann", before30d = false, before7d = false), PriorWork("ann", true, true))
      val result = ConfigService.newContributors(rows, prior, now, 10)
      result.past30Days.contributors mustBe empty
    }

    "leave out of both windows a person with work from before 30 days ago" in {
      val result = build(Seq("seattle" -> row("vet", 50, 0, 1)), before30d = Set("vet"), before7d = Set("vet"))
      result.past7Days mustBe NewContributorWindow(Seq.empty, 0)
      result.past30Days mustBe NewContributorWindow(Seq.empty, 0)
    }

    "list someone with uncounted work 20 days ago and counted work 3 days ago in the 30-day window only" in {
      val result = build(Seq("seattle" -> row("mid", 3, 0, 3)), before7d = Set("mid"))
      result.past7Days.contributors mustBe empty
      result.past30Days.contributors.map(_.userId) mustBe Seq("mid")
    }

    "take the earliest sign-up across cities, and allow it to come after the first contribution" in {
      val result = build(
        Seq(
          "seattle" -> row("ann", 1, 0, firstDaysAgo = 6, signedUpDaysAgo = Some(2)),
          "chicago" -> row("ann", 1, 0, firstDaysAgo = 4, signedUpDaysAgo = Some(1))
        )
      )
      val ann = result.past7Days.contributors.head
      ann.signedUpAt mustBe Some(now.minusDays(2))
      ann.signedUpAt.get.isAfter(ann.firstAt) mustBe true
    }

    "take the earliest first visit across cities" in {
      val ann = build(
        Seq("seattle" -> row("ann", 1, 0, 1, visitDaysAgo = 3), "chicago" -> row("ann", 1, 0, 1, visitDaysAgo = 9))
      ).past7Days.contributors.head
      ann.firstVisitAt mustBe now.minusDays(9)
    }

    "leave the sign-up empty when no city knows it, keeping the first visit to show in its place" in {
      val ann = build(Seq("seattle" -> row("ann", 1, 0, 1, visitDaysAgo = 3))).past7Days.contributors.head
      ann.signedUpAt mustBe None
      ann.firstVisitAt mustBe now.minusDays(3)
    }

    "order busiest first with the user id breaking ties, cap each window, and report the uncapped total" in {
      val rows = Seq(
        "seattle" -> row("c", 5, 0, 1),
        "seattle" -> row("b", 2, 3, 1),
        "seattle" -> row("a", 1, 4, 1),
        "seattle" -> row("d", 1, 0, 1)
      )
      val result = build(rows, limit = 2)
      result.past7Days.contributors.map(_.userId) mustBe Seq("a", "b")
      result.past7Days.total mustBe 4
      result.past30Days.total mustBe 4
      build(rows).past30Days.contributors.map(_.userId) mustBe Seq("a", "b", "c", "d")
    }

    "break ties by user id whatever order the cities answered in" in {
      // Enough people that grouping hashes them, so only the explicit tie-break can put them in id order.
      val ids  = Seq("u05", "u03", "u08", "u01", "u07", "u04", "u02", "u06")
      val rows = ids.map(id => "seattle" -> row(id, 2, 1, 1))
      build(rows).past30Days.contributors.map(_.userId) mustBe ids.sorted
      build(rows.reverse).past30Days.contributors.map(_.userId) mustBe ids.sorted
    }

    "keep the role and the measurement time" in {
      val result = build(Seq("seattle" -> row("own", 1, 0, 1, role = "Owner")))
      result.asOf mustBe now
      result.past7Days.contributors.head.role mustBe "Owner"
    }
  }
}
