package service

import util.SidewalkSpec

import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.{CountDownLatch, TimeUnit}
import scala.concurrent.duration.DurationInt
import scala.concurrent.{Await, ExecutionContext, Future, Promise}

/**
 * The bound on how wide a fan-out may get (#4526).
 *
 * `getCrossCityHours` fans out over the connection pool and the GA traffic fetch over the Data API's concurrency
 * (Planning#8). Whether the batching actually caps what is in flight is observable with a counter, so it is checked
 * here rather than inferred from a page that happens to load.
 */
class InBatchesSpec extends SidewalkSpec {

  private given ec: ExecutionContext = ExecutionContext.global

  "inBatches" should {
    "never run more than a batch at once, which is the whole point of not fanning out to 52 connections" in {
      // Every item parks until released, so each future the fold has started is still in flight and countable. An
      // eager fan-out would put all 20 in flight; a batched one can only ever hold 4.
      val inFlight     = AtomicInteger(0)
      val peak         = AtomicInteger(0)
      val gates        = Seq.fill(20)(Promise[Int]())
      val firstBatchUp = CountDownLatch(4)

      val run = Batching.inBatches(gates.indices, batchSize = 4) { i =>
        peak.updateAndGet(_ max inFlight.incrementAndGet())
        firstBatchUp.countDown()
        gates(i).future.map { v => inFlight.decrementAndGet(); v }
      }

      firstBatchUp.await(30, TimeUnit.SECONDS) mustBe true
      peak.get mustBe 4 // the rest are still unstarted, waiting on this batch rather than on a connection
      gates.zipWithIndex.foreach { case (gate, i) => gate.success(i) }
      Await.result(run, 30.seconds) mustBe gates.indices
      peak.get mustBe 4
    }

    "run the batches one after another, not all at once" in {
      // Later items resolve instantly, so only sequencing can keep them from starting while item 0 is parked.
      val started      = AtomicInteger(0)
      val firstBatchUp = CountDownLatch(2)
      val gate         = Promise[Int]()

      val run = Batching.inBatches(0 until 6, batchSize = 2) { i =>
        started.incrementAndGet()
        firstBatchUp.countDown()
        if (i == 0) gate.future else Future.successful(i)
      }

      firstBatchUp.await(30, TimeUnit.SECONDS) mustBe true
      started.get mustBe 2
      run.isCompleted mustBe false
      gate.success(0)
      Await.result(run, 30.seconds) mustBe (0 until 6)
      started.get mustBe 6
    }

    "return one result per item, in the order given" in {
      val out =
        Batching.inBatches(Seq("a", "b", "c", "d", "e"), batchSize = 2)(s => Future.successful(s.toUpperCase))
      Await.result(out, 30.seconds) mustBe Seq("A", "B", "C", "D", "E")
    }

    "handle an empty list and a batch larger than the work" in {
      Await.result(Batching.inBatches(Seq.empty[Int], batchSize = 6)(Future.successful), 30.seconds) mustBe empty
      Await.result(Batching.inBatches(Seq(1, 2), batchSize = 99)(Future.successful), 30.seconds) mustBe Seq(1, 2)
    }

    "refuse a batch size that would never make progress" in {
      Seq(0, -1).foreach { bad =>
        an[IllegalArgumentException] must be thrownBy Batching.inBatches(Seq(1), bad)(Future.successful)
      }
    }

    "fail the whole fan-out if an item fails, so a caller can't mistake a partial answer for a complete one" in {
      // getCrossCityHours relies on this: it recovers per city *before* handing work here, precisely so that one
      // unreadable schema costs its own row rather than the volunteer's whole total.
      val out = Batching.inBatches(0 until 4, batchSize = 2) { i =>
        if (i == 3) Future.failed(RuntimeException("boom")) else Future.successful(i)
      }
      a[RuntimeException] must be thrownBy Await.result(out, 30.seconds)
    }
  }

  "atMostAtOnce" should {
    "never run more than the limit at once" in {
      // Every item parks until released, so whatever has been started is still in flight and countable.
      val inFlight = AtomicInteger(0)
      val peak     = AtomicInteger(0)
      val gates    = Seq.fill(20)(Promise[Int]())
      val lanesUp  = CountDownLatch(4)

      val run = Batching.atMostAtOnce(gates.indices, limit = 4) { i =>
        // Counted first and on its own: updateAndGet reruns its function when two lanes collide.
        val now = inFlight.incrementAndGet()
        peak.updateAndGet(_ max now)
        lanesUp.countDown()
        gates(i).future.map { v => inFlight.decrementAndGet(); v }
      }

      lanesUp.await(30, TimeUnit.SECONDS) mustBe true
      peak.get mustBe 4
      gates.zipWithIndex.foreach { case (gate, i) => gate.success(i) }
      Await.result(run, 30.seconds) mustBe gates.indices
      peak.get mustBe 4
    }

    "keep starting items while a slow one is still running, so one slow GA property can't stall the rest (#6204)" in {
      // Item 0 parks, so the other five can only all run if the second lane keeps taking items past it.
      val gate       = Promise[Int]()
      val othersDone = CountDownLatch(5)

      val run = Batching.atMostAtOnce(0 until 6, limit = 2) { i =>
        if (i == 0) gate.future else Future { othersDone.countDown(); i }
      }

      othersDone.await(30, TimeUnit.SECONDS) mustBe true
      run.isCompleted mustBe false
      gate.success(0)
      Await.result(run, 30.seconds) mustBe (0 until 6)
    }

    "return one result per item, in the order given, whatever order they finish in" in {
      val gates = Seq.fill(5)(Promise[String]())
      val run   = Batching.atMostAtOnce(gates.indices, limit = 5)(i => gates(i).future)
      gates.indices.reverse.foreach(i => gates(i).success(s"item $i"))
      Await.result(run, 30.seconds) mustBe gates.indices.map(i => s"item $i")
    }

    "handle an empty list and a limit larger than the work" in {
      Await.result(Batching.atMostAtOnce(Seq.empty[Int], limit = 6)(Future.successful), 30.seconds) mustBe empty
      Await.result(Batching.atMostAtOnce(Seq(1, 2), limit = 99)(Future.successful), 30.seconds) mustBe Seq(1, 2)
    }

    "refuse a limit that would never make progress" in {
      Seq(0, -1).foreach { bad =>
        an[IllegalArgumentException] must be thrownBy Batching.atMostAtOnce(Seq(1), bad)(Future.successful)
      }
    }

    "fail the whole fan-out if an item fails, and start nothing after it" in {
      val started = AtomicInteger(0)
      val out     = Batching.atMostAtOnce(0 until 10, limit = 1) { i =>
        started.incrementAndGet()
        if (i == 2) Future.failed(RuntimeException("boom")) else Future.successful(i)
      }
      a[RuntimeException] must be thrownBy Await.result(out, 30.seconds)
      started.get mustBe 3
    }

    "fail, rather than throw, when the work itself throws" in {
      val out = Batching.atMostAtOnce(Seq(1), limit = 1)(_ => throw RuntimeException("boom"))
      a[RuntimeException] must be thrownBy Await.result(out, 30.seconds)
    }
  }
}
