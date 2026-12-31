import com.typesafe.sbt.packager.MappingsHelper.directory
import com.typesafe.sbt.web.PathMapping
import com.typesafe.sbt.web.pipeline.Pipeline

name := """sidewalk-webpage"""

version := "11.24.0"

scalaVersion := "3.9.0"

// An idle server sits on ~1GB, and the default keeps one alive per worktree for a week.
Global / serverIdleTimeout := Some(scala.concurrent.duration.Duration(1, "hour"))

// These lines prevent documentation from being generated. Once we clean up our Scaladoc, we can remove these lines.
Compile / doc / sources                := Seq.empty
Compile / packageDoc / publishArtifact := false

// Need these for the geotools dependencies.
resolvers ++= Seq(
  "geosolutions" at "https://maven.geo-solutions.it/",
  "OSGeo" at "https://repo.osgeo.org/repository/release/"
)

// Play: https://mvnrepository.com/artifact/org.playframework/play?repo=central
libraryDependencies ++= Seq(
  // General Play stuff. These take their version from the Play sbt plugin, so a plugin bump moves them all together.
  "org.playframework" %% "play-guice"          % play.core.PlayVersion.current,
  "org.playframework" %% "play-cache"          % play.core.PlayVersion.current,
  "org.playframework" %% "play-ws"             % play.core.PlayVersion.current,
  "org.playframework" %% "play-caffeine-cache" % play.core.PlayVersion.current,
  "org.playframework" %% "play-mailer" % "10.1.0", // play-mailer is on a different versioning scheme than Play itself.
  "org.playframework" %% "play-mailer-guice" % "10.1.0", // play-mailer is on a different versioning scheme than Play itself.
  "org.playframework" %% "play-json" % "3.0.6", // play-json is on a different versioning scheme than Play itself.

  // Authentication using Silhouette.
  "org.playframework.silhouette" %% "play-silhouette"                 % "10.0.4",
  "org.playframework.silhouette" %% "play-silhouette-password-bcrypt" % "10.0.4",
  "org.playframework.silhouette" %% "play-silhouette-crypto-jca"      % "10.0.4",
  "org.playframework.silhouette" %% "play-silhouette-persistence"     % "10.0.4",
  "net.codingwell" %% "scala-guice" % "6.0.0", // This on top of play-guice, I think to simplify SilhouetteModule.scala.

  // Slick and Postgres stuff.
  "org.postgresql"     % "postgresql"            % "42.7.15",
  "org.playframework" %% "play-slick"            % "6.2.0",
  "org.playframework" %% "play-slick-evolutions" % "6.2.0",

  // Slick-pg modules and dependencies.
  "com.github.tminglei" %% "slick-pg"           % "0.23.1",
  "com.github.tminglei" %% "slick-pg_jts_lt"    % "0.23.1",
  "com.github.tminglei" %% "slick-pg_play-json" % "0.23.1",
  "org.locationtech.jts" % "jts-core"           % "1.20.0",

  // Reads EXIF (photos) and QuickTime/MP4 atoms (videos, for the later #4054 increments) from user-uploaded story
  // media. Pure Java, one small transitive dep (xmpcore). Used transiently on ingest; precise values are discarded.
  "com.drewnoakes" % "metadata-extractor" % "2.22.0",

  // Used to create the shapefile and GeoPackage exports (ShapefilesCreatorHelper). Served by the OSGeo resolver above.
  "org.geotools" % "gt-shapefile" % "35.2",
  "org.geotools" % "gt-epsg-hsql" % "35.2",
  "org.geotools" % "gt-geopkg"    % "35.2",

  // Testing. scalatestplus-play pulls in ScalaTest + Play's test helpers (FakeRequest, route, etc.).
  "org.scalatestplus.play" %% "scalatestplus-play" % "7.0.2" % Test
)

lazy val root = (project in file(".")).enablePlugins(PlayScala)

// Package the scripts/ directory into the staged/dist build. ClusterService shells out to scripts/label_clustering.py
// at runtime via a working-directory-relative path, so a prod/staged app (whose working dir is the stage dir, not the
// repo root) can only find it if it's copied into the distribution alongside the app.
Universal / mappings ++= directory(baseDirectory.value / "scripts")

// Content-fingerprint every asset (#4486): sbt-digest writes an `<md5>-<name>` copy, `assets.path(...)` resolves to
// it, and `Assets.versioned` serves that `immutable` for a year instead of the one-hour default. Originals stay in
// place, so hardcoded `/assets/...` paths still resolve (uncached).
//
// Covering everything, not just the render-blocking JS/CSS, is a correctness fix. Play's fallback ETag comes from an
// asset's path plus a last-modified date that sbt's `packageTimestamp` freezes at 2010-01-01, so swapping a file's
// bytes under the same name leaves cached copies revalidating to a 304 forever. Costs ~291MB per staged instance.
//
// Leave this unscoped. sbt-web feeds plain `pipelineStages` into `pipeline`, which only `stage`/`dist` run, but feeds
// `Assets / pipelineStages` into `Assets / mappings` -> `Assets / assets`, which Play's dev build link runs on every
// request. Scoping it to Assets therefore fingerprints during `run` as well, which buys nothing (dev serves
// `no-cache`) and grows `target/web` from 290MB to ~880MB in every checkout and QA worktree.
pipelineStages := Seq(fingerprintCssAssetUrls, digest)

// Every view can emit its page's stylesheet tags with `@ViteAssets.stylesheets("<entry>")` (#5651).
TwirlKeys.templateImports += "views.ViteAssets"

// Points every `url(...)` in a CSS asset at the fingerprinted copy `digest` is about to write (#5094): a stylesheet is
// static text out of the assets jar, so no interpolation point reaches those URLs. Must precede `digest` above — see
// project/CssAssetUrls.scala.
val fingerprintCssAssetUrls = taskKey[Pipeline.Stage]("Rewrite CSS url(...) references to their fingerprinted names.")

fingerprintCssAssetUrls := {
  val targetDir = WebKeys.webTarget.value / "css-asset-urls"
  val log       = streams.value.log
  (mappings: Seq[PathMapping]) => CssAssetUrls(mappings, targetDir, log)
}

// Stamp git metadata into the binary at build time (generates models.utils.BuildInfo), so the running app can report
// exactly what code it was built from (surfaced on the admin pages' deployment-info strip). Deploy builds run from
// full persistent clones on the deploy server, so real values are the norm; every value degrades gracefully to
// None/false when git can't answer (a shallow/tagless CI checkout, a tarball build) — the build must never fail over
// this. Deliberately no build timestamp: it would change the generated source on every compile and trigger needless
// recompilation under `~ run`. The `-c safe.directory` guard covers repos owned by a different user than the build
// process (dockerized dev, the deploy servers).
Compile / sourceGenerators += Def.task {
  def git(args: String*): Option[String] = scala.util
    .Try {
      val cmd = Seq("git", "-c", s"safe.directory=${baseDirectory.value.getAbsolutePath}") ++ args
      scala.sys.process.Process(cmd, baseDirectory.value).!!(scala.sys.process.ProcessLogger(_ => ())).trim
    }
    .toOption
    .filter(_.nonEmpty)

  // Escape backslashes/quotes before splicing into the generated source, so an odd tag name can't break the compile.
  def lit(o: Option[String]): String =
    o.fold("None")(v => "Some(\"" + v.replace("\\", "\\\\").replace("\"", "\\\"") + "\")")
  val sha      = git("rev-parse", "HEAD")
  val describe = git("describe", "--tags", "--always")
  val dirty    = git("status", "--porcelain").isDefined // Clean tree -> empty output -> None.

  val file = (Compile / sourceManaged).value / "models" / "utils" / "BuildInfo.scala"
  IO.write(
    file,
    s"""package models.utils
       |
       |/** Git metadata captured at build time. GENERATED by the sourceGenerator in build.sbt — do not edit. */
       |object BuildInfo {
       |
       |  /** Full SHA of the commit the app was built from; None if git couldn't answer at build time. */
       |  val gitSha: Option[String] = ${lit(sha)}
       |
       |  /** `git describe --tags --always` at build time: the nearest ancestor release tag and distance from it. */
       |  val gitDescribe: Option[String] = ${lit(describe)}
       |
       |  /** Whether the working tree had uncommitted changes at build time. */
       |  val gitDirty: Boolean = $dirty
       |}
       |""".stripMargin
  )
  Seq(file)
}.taskValue

// The families of public/ assets whose URLs frontend JS builds at runtime, and so must be able to fingerprint through
// `util.assetPath` (#4893). Everything under these prefixes goes into the generated inventory below, which
// AssetManifestService turns into the `window.assetDigests` stamp main.scala.html puts on every page.
//
// tools/lint/check-asset-paths.mjs parses this Seq to decide which logical paths `util.assetPath` may name, so keep
// each prefix a plain quoted string.
val assetManifestPrefixes = Seq(
  "audio", "images/badges", "images/examples", "images/explore", "images/icons", "images/logos", "images/pano-tutorial",
  "images/tutorials", "images/validate", "locales"
)

// Generate models.utils.AssetInventory: the sorted logical paths of every file under the prefixes above, so the app
// can ask `AssetsFinder` for each one's fingerprinted URL at startup without walking the filesystem itself.
//
// Fails the build on a prefix that doesn't resolve, unlike the git metadata above. `public/` is always present, so a
// missing prefix means a renamed asset family — and skipping it would silently un-fingerprint every URL in that family
// with nothing going red (`AssetsFinder.path` returns the plain path for an asset it can't find, it never throws).
//
// Output is sorted and deterministic so the generated source is byte-identical between compiles and zinc has nothing
// to recompile.
Compile / sourceGenerators += Def.task {
  val publicDir          = baseDirectory.value / "public"
  val paths: Seq[String] = assetManifestPrefixes.flatMap { prefix =>
    val dir = publicDir / prefix
    if (!dir.isDirectory) {
      sys.error(
        s"build.sbt: asset manifest prefix 'public/$prefix' is not a directory. If the asset family moved, " +
          "update assetManifestPrefixes (and the util.assetPath call sites naming it)."
      )
    }
    (dir ** "*")
      .get()
      .filter(_.isFile)
      .flatMap(_.relativeTo(publicDir))
      .map(_.getPath.replace('\\', '/'))
      // Editor/OS droppings (.DS_Store, .gitkeep) are not assets anything asks for.
      .filterNot(_.split('/').exists(_.startsWith(".")))
  }.sorted

  // Escape before splicing, so an unusual filename can't break the generated source the way it can't break BuildInfo.
  def lit(p: String): String = "\"" + p.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

  val file = (Compile / sourceManaged).value / "models" / "utils" / "AssetInventory.scala"
  IO.write(
    file,
    s"""package models.utils
       |
       |/**
       | * Logical paths of the public/ assets whose URLs frontend JS builds at runtime (#4893).
       | *
       | * GENERATED by the sourceGenerator in build.sbt from `assetManifestPrefixes` — do not edit. Sorted, so the
       | * generated source only changes when the asset tree does.
       | */
       |object AssetInventory {
       |
       |  /** Every inventoried asset's path under `public/`, e.g. `images/icons/openhand.cur`. Sorted. */
       |  val paths: Seq[String] = Seq(
       |${paths.map(p => s"    ${lit(p)}").mkString(",\n")}
       |  )
       |}
       |""".stripMargin
  )
  Seq(file)
}.taskValue

// ScalaTest runs suites concurrently by default, which is wrong for this suite twice over (#5042). Every
// GuiceOneAppPerSuite spec boots its own app with its own 25-connection pool (`slick.dbs.default.db.maxConnections`),
// so four concurrent boots exhaust a stock Postgres and abort the run with "Pool is empty, failed to create/setup
// connection" — the constraint that kept backend-tests on a hand-listed subset. And every DB-backed spec shares the
// one connected city schema, so concurrent suites read each other's writes no matter how large the pool is.
Test / parallelExecution := false

// Statement-coverage ratchet (#4743), enforced by backend-tests; see docs/testing-and-ci.md.
//
// Read the new figure off a CI run before raising this. A local run scores far higher: CI's schema is empty where a
// local one is seeded, so the data-dependent paths go unmeasured there, and a floor set from a local number fails
// every PR. 65 sits under a CI run that measured 69.83%.
coverageMinimumStmtTotal := 65
coverageFailOnMinimum    := true

// Twirl templates emit the JS reverse router for the browser, so nothing calls it from Scala: 692 statements no test
// can reach. The Scala router and the templates themselves stay in — the functional specs render pages and route
// requests, so their coverage is real.
coverageExcludedPackages := """controllers\.javascript\..*"""

scalacOptions ++= Seq(
  // Play's sbt plugin already passes -deprecation and -unchecked, and Scala 3 rejects a flag that's set twice.
  "-feature", // Emit warning and location for usages of features that should be imported explicitly.

  // Generated code gets a pass on -Werror, since we can't fix its warnings. The -Wconf paths name sbt's output folders,
  // so no checkout path matches.
  "-Werror",                        // Fail the compilation if there are any warnings...
  "-Wconf:src=.*/twirl/main/.*:s",  // ...except in Twirl templates (.scala.html)...
  "-Wconf:src=.*/routes/main/.*:s", // ...and the routes file.
  "-Wshadow:all",                   // Warn when a name hides one from a parent class or an outer scope.
  "-Wrecurse-with-default",         // Warn when a method calls itself with a default argument.
  "-Wunused:nowarn",                // Warn if a @nowarn annotation silences nothing.
  "-Wunused:imports",               // Warn if an import is unused.
  "-Wunused:explicits",             // Warn if an explicit parameter is unused.
  "-Wunused:implicits",             // Warn if an implicit parameter is unused.
  "-Wunused:privates",              // Warn if a private member is unused.
  "-Wunused:locals",                // Warn if a local definition is unused.
  "-Wvalue-discard",                // Warn when non-Unit expression results are unused.
  "-Wsafe-init",                    // Warn when a field could be read before it is set.
  "-Winfer-union",                  // Warn when a type comes out as `A | B`, usually because two branches disagree.
  "-Wimplausible-patterns",         // Warn when a `case` compares against a value it can never equal.
  "-Wenum-comment-discard",         // Warn when a doc comment between enum cases is dropped.
  "-Wwrong-arrow"                   // Warn when `=>` is used where `?=>` was meant.
)

// A test often ends on `if (hasData) result mustBe expected`, which the value-discard check would flag.
Test / scalacOptions += "-Wconf:msg=discarded non-Unit value of type org.scalatest.Assertion:s"

javacOptions ++= Seq("-source", "21", "-target", "21")
// Heap for the forked test JVM, which is all this ever reached — prod's comes from the deploy tooling (#4564).
// Measured: the suite uses ~160MB, peaking near 1.3GB under scoverage. A bigger ceiling isn't free, since the JVM
// stops bothering to collect and grows into it, and -Xms is claimed up front even to run one spec.
Test / javaOptions ++= Seq("-Xmx2048M", "-Xms512M")

// Specs start from application.conf, whose AI settings are production's, so without these a spec that retypes a label
// sends a request to the real AI server (#6264). They beat the config file, and a spec's own config beats them. One
// that needs the AI turns on `ai-enabled` and replaces the WSClient, leaving the address, which refuses every
// connection, alone. AiOfflineInTestsSpec checks all this.
Test / javaOptions ++= Seq("-Dai-enabled=false", "-Dsidewalk-ai-api-hostname=127.0.0.1:1")
