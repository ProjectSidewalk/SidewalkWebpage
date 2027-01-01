package service

import play.api.libs.json.Json
import service.BackupFreshness.given
import util.SidewalkSpec

import java.nio.file.attribute.{FileTime, PosixFilePermissions}
import java.nio.file.{Files, Path}
import scala.util.{Try, Using}

/**
 * Tests for the backup-freshness panel's scan and judgement (#4571).
 *
 * The contracts pinned here are the ones that decide whether a night without a backup can go unnoticed: a vanished
 * directory is red rather than empty, a kind that dropped out of retention still gets a row, age comes from mtime,
 * and a short file is called out without the panel going yellow every evening while the job is writing.
 */
class BackupFreshnessSpec extends SidewalkSpec {

  private val Hour: Long = 60L * 60 * 1000
  private val Day: Long  = 24 * Hour
  private val Now: Long  = 1_800_000_000_000L
  private val GB: Long   = 1_000_000_000L

  private def file(name: String, ageMs: Long, bytes: Long = 340 * GB) = BackupFile(name, Now - ageMs, bytes)

  /** A healthy fortnight: the kinds alternate nightly, the newest written last night. */
  private val healthy = Seq(
    file("prod_2026-10-20.sql", 14 * Hour),
    file("prod_2026-10-19.base.tar", 38 * Hour, 430 * GB),
    file("prod_2026-10-18.sql", 62 * Hour),
    file("prod_2026-10-17.base.tar", 86 * Hour, 430 * GB),
    file("prod_2026-10-16.sql", 110 * Hour)
  )

  private def kind(report: BackupFreshnessReport, k: String) = report.kinds.find(_.kind == k).get

  private def withTempDir[T](body: Path => T): T = {
    val dir = Files.createTempDirectory("backup-freshness")
    try body(dir)
    finally {
      Try(Files.setPosixFilePermissions(dir, PosixFilePermissions.fromString("rwx------")))
      Using.resource(Files.list(dir))(_.forEach(p => Files.delete(p)))
      Files.delete(dir)
    }
  }

  "BackupFreshness.scan" should {
    "report an unset directory as neutral, never as an alarm" in {
      val report = BackupFreshness.scan(None, Now)
      report.state mustBe "not_configured"
      report.status mustBe "neutral"
      report.kinds mustBe empty
    }

    "report a configured directory that does not exist as unavailable and red" in {
      withTempDir { dir =>
        val report = BackupFreshness.scan(Some(dir.resolve("gone")), Now)
        report.state mustBe "unavailable"
        report.status mustBe "bad"
        report.error.get must include("does not exist")
        report.kinds mustBe empty
      }
    }

    "report an unreadable directory as unavailable" in {
      withTempDir { dir =>
        val locked = Try(Files.setPosixFilePermissions(dir, PosixFilePermissions.fromString("-wx------"))).isSuccess
        // Root reads anything, and a non-POSIX filesystem has no such mode, so neither can make this case.
        assume(locked && !Files.isReadable(dir), "cannot make an unreadable directory here")
        val report = BackupFreshness.scan(Some(dir), Now)
        report.state mustBe "unavailable"
        report.error.get must include("not readable")
      }
    }

    "read files from disk by mtime and size, skipping subdirectories" in {
      withTempDir { dir =>
        val sql = Files.write(dir.resolve("a.sql"), Array.fill[Byte](10)(1))
        Files.setLastModifiedTime(sql, FileTime.fromMillis(Now - 2 * Hour))
        Files.createDirectory(dir.resolve("nested.sql"))
        val report = BackupFreshness.scan(Some(dir), Now)
        report.state mustBe "ok"
        kind(report, "sql").count mustBe 1
        kind(report, "sql").newestBytes mustBe Some(10L)
        kind(report, "sql").newestModifiedMs mustBe Some(Now - 2 * Hour)
        Files.delete(dir.resolve("nested.sql"))
      }
    }

    "not follow a symlink, which is not a dump the job wrote" in {
      withTempDir { dir =>
        val real = Files.write(dir.resolve("real.txt"), Array.fill[Byte](10)(1))
        Files.createSymbolicLink(dir.resolve("link.sql"), real)
        kind(BackupFreshness.scan(Some(dir), Now), "sql").note mustBe "none_found"
      }
    }

    "report a directory whose files cannot be stat'ed as unavailable, not as empty" in {
      withTempDir { dir =>
        Files.write(dir.resolve("a.sql"), Array.fill[Byte](10)(1))
        val locked = Try(Files.setPosixFilePermissions(dir, PosixFilePermissions.fromString("r--------"))).isSuccess
        assume(locked && !Files.isExecutable(dir), "cannot make an untraversable directory here")
        BackupFreshness.scan(Some(dir), Now).state mustBe "unavailable"
      }
    }
  }

  "BackupFreshness.readFile" should {
    "skip a file pruned or renamed since it was listed, rather than failing the scan" in {
      withTempDir { dir => BackupFreshness.readFile(dir.resolve("pruned.sql")) mustBe None }
    }
  }

  "BackupFreshness.configuredDir" should {
    "read an unset or blank setting as not configured" in {
      BackupFreshness.configuredDir(None) mustBe None
      BackupFreshness.configuredDir(Some("  ")) mustBe None
      BackupFreshness.configuredDir(Some(" /backups ")).map(_.toString) mustBe Some("/backups")
    }
  }

  "BackupFreshness.kindOf" should {
    "classify by suffix, ignoring case and any compressor suffix" in {
      Seq("x.sql", "x.SQL", "x.sql.gz", "x.sql.zst", "x.dump").map(BackupFreshness.kindOf).distinct mustBe Seq("sql")
      Seq("x.base.tar", "x.tar", "x.tar.gz", "x.tar.xz", "x.tgz").map(BackupFreshness.kindOf).distinct mustBe Seq(
        "base"
      )
      // A compressor suffix on its own, or a temp name, is not a dump.
      Seq("backup_pg.sh", "x.log", "README", "x.gz", "x.sql.tmp").map(BackupFreshness.kindOf).distinct mustBe
        Seq("other")
    }

    "not take the WAL archive pg_basebackup writes beside base.tar for a base backup" in {
      Seq("pg_wal.tar", "pg_wal.tar.gz", "prod_pg_wal.tar").map(BackupFreshness.kindOf).distinct mustBe Seq("other")
    }
  }

  "BackupFreshness.assess" should {
    "read a healthy alternating week as good, with the newest of each kind by mtime" in {
      // Listed out of order so that picking the first file, or sorting by name, would be caught.
      val report = BackupFreshness.assess(healthy.reverse, Now)
      report.status mustBe "good"
      report.newestKind mustBe Some("sql")
      report.newestModifiedMs mustBe Some(Now - 14 * Hour)
      kind(report, "sql").newestName mustBe Some("prod_2026-10-20.sql")
      kind(report, "sql").count mustBe 3
      kind(report, "base").newestName mustBe Some("prod_2026-10-19.base.tar")
      kind(report, "base").note mustBe "fresh"
    }

    "use mtime, not the name, to find the newest" in {
      val report = BackupFreshness.assess(Seq(file("z_old.sql", 3 * Day), file("a_new.sql", 1 * Hour)), Now)
      kind(report, "sql").newestName mustBe Some("a_new.sql")
    }

    "count unrecognized files without alarming on them" in {
      val report = BackupFreshness.assess(healthy :+ file("backup_pg.sh", 30 * Day, 2000), Now)
      report.otherCount mustBe 1
      report.status mustBe "good"
    }

    "not count a recent unrecognized file as the newest backup" in {
      val stale  = Seq(file("a.sql", 5 * Day), file("b.tar", 5 * Day), file("nightly.log", Hour))
      val report = BackupFreshness.assess(stale, Now)
      report.newestKind must not be Some("other")
      report.newestModifiedMs mustBe Some(Now - 5 * Day)
      report.newestStatus mustBe Some("bad")
    }

    "always report both kinds, so one that fell out of retention reads none_found and red" in {
      val onlySql = healthy.filter(f => BackupFreshness.kindOf(f.name) == "sql")
      val report  = BackupFreshness.assess(onlySql, Now)
      kind(report, "base").count mustBe 0
      kind(report, "base").note mustBe "none_found"
      kind(report, "base").status mustBe "bad"
      report.status mustBe "bad"
    }

    "read an empty directory as red" in {
      val report = BackupFreshness.assess(Seq.empty, Now)
      report.status mustBe "bad"
      report.newestStatus mustBe None
      report.kinds.map(_.note) mustBe Seq("none_found", "none_found")
    }

    // Literal ages rather than the constants, so that moving a threshold fails here.
    "map ages onto the per-kind and newest-of-any thresholds" in {
      def at(ageMs: Long)     = BackupFreshness.assess(Seq(file("a.sql", ageMs), file("b.tar", ageMs)), Now)
      def newest(ageMs: Long) = at(ageMs).newestStatus.get
      def sql(ageMs: Long)    = (kind(at(ageMs), "sql").status, kind(at(ageMs), "sql").note)
      newest(2 * Day) mustBe "good"
      newest(2 * Day + 1) mustBe "warn"
      at(2 * Day + 1).status mustBe "warn"
      newest(4 * Day) mustBe "warn"
      newest(4 * Day + 1) mustBe "bad"
      sql(3 * Day) mustBe ("good", "fresh")
      sql(3 * Day + 1) mustBe ("warn", "stale")
      sql(6 * Day) mustBe ("warn", "stale")
      sql(6 * Day + 1) mustBe ("bad", "stale")
    }

    "turn the overall status red when one kind stops while the other keeps landing" in {
      val baseStopped = Seq(file("new.sql", 10 * Hour), file("old.tar", 7 * Day))
      val report      = BackupFreshness.assess(baseStopped, Now)
      report.newestStatus mustBe Some("good")
      report.status mustBe "bad"
    }

    "flag a finished newest file far below its largest sibling as possibly truncated" in {
      val files = healthy :+ file("prod_2026-10-21.sql", 5 * Hour, 20 * GB)
      val sql   = kind(BackupFreshness.assess(files, Now), "sql")
      sql.largestOtherBytes mustBe Some(340 * GB)
      sql.note mustBe "small"
      sql.status mustBe "warn"
    }

    "call a small newest file that is still being written writing, without changing its status" in {
      val files = healthy :+ file("prod_2026-10-21.sql", 30L * 60 * 1000, 20 * GB)
      val sql   = kind(BackupFreshness.assess(files, Now), "sql")
      sql.note mustBe "writing"
      sql.status mustBe "good"
    }

    "draw the small line at a quarter of the largest sibling, and the writing line at four hours" in {
      def note(ageMs: Long, bytes: Long) =
        kind(
          BackupFreshness.assess(Seq(file("new.sql", ageMs, bytes), file("old.sql", 2 * Day, 400 * GB)), Now),
          "sql"
        ).note
      note(5 * Hour, 100 * GB) mustBe "fresh"
      note(5 * Hour, 100 * GB - 1) mustBe "small"
      note(4 * Hour, 1 * GB) mustBe "small"
      note(4 * Hour - 1, 1 * GB) mustBe "writing"
    }

    "keep flagging a job that fails every time, rather than measuring failures against each other" in {
      // Empty, a bare header, an empty tar, and a run that died a little way in.
      for (stub <- Seq(0L, 20L, 1024L, 50_000_000L)) {
        val failed = Seq(1, 3, 5).map(d => file(s"failed_$d.sql", d * Day, stub))
        val good   = Seq(7, 9).map(d => file(s"good_$d.sql", d * Day))
        val sql    = kind(BackupFreshness.assess(failed ++ good, Now), "sql")
        sql.note mustBe "small"
        sql.status mustBe "warn"
        // And once retention has pruned the last good dump, leaving only failures.
        kind(BackupFreshness.assess(failed, Now), "sql").note mustBe "small"
      }
    }

    "measure against the largest sibling, so failures above the floor can't outvote the good dumps" in {
      val failed = Seq(1, 3, 5).map(d => file(s"failed_$d.sql", d * Day, 5 * GB))
      val good   = Seq(7, 9).map(d => file(s"good_$d.sql", d * Day))
      kind(BackupFreshness.assess(failed ++ good, Now), "sql").note mustBe "small"
    }

    "call an old short file stale, the worse of its two problems" in {
      val files = Seq(file("new.sql", 7 * Day, 1 * GB), file("old.sql", 9 * Day))
      val sql   = kind(BackupFreshness.assess(files, Now), "sql")
      (sql.note, sql.status) mustBe ("stale", "bad")
    }

    "size-check base.tar when its WAL archive is the newer file" in {
      val files = Seq(
        file("pg_wal.tar", 9 * Hour, 16_000_000),
        file("base.tar", 10 * Hour, 20 * GB),
        file("old_base.tar", 58 * Hour, 430 * GB)
      )
      val base = kind(BackupFreshness.assess(files, Now), "base")
      base.newestName mustBe Some("base.tar")
      base.note mustBe "small"
    }

    "not compare a lone file with siblings it does not have, but still flag one too small to be a dump" in {
      def lone(bytes: Long) = kind(BackupFreshness.assess(Seq(file("only.sql", 10 * Hour, bytes)), Now), "sql").note
      lone(20 * GB) mustBe "fresh"
      lone(1_000_000_000) mustBe "fresh"
      lone(999_999_999) mustBe "small"
      lone(0) mustBe "small"
    }
  }

  "the JSON" should {
    "use snake_case and carry epoch milliseconds for the page to format" in {
      val js = Json.toJson(BackupFreshness.assess(healthy, Now))
      (js \ "newest_modified_ms").as[Long] mustBe Now - 14 * Hour
      (js \ "kinds" \ 0 \ "newest_bytes").as[Long] mustBe 340 * GB
      (js \ "other_count").as[Int] mustBe 0
    }
  }
}
