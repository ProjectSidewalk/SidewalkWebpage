package service

import java.util.concurrent.atomic.AtomicInteger
import scala.concurrent.{ExecutionContext, Future}
import scala.util.{Failure, Success}

/**
 * Bounded fan-out for services that run the same work over many items without starting all of it at once.
 *
 * `UserService`'s cross-city hours query is bounded by the connection pool (#4526) and `TrafficService`'s GA fetch
 * by the Data API's concurrency (Planning#8) — neither owns the helper, so it lives here.
 */
object Batching {

  /**
   * Runs `work` over `items` `batchSize` at a time, each batch concurrently and the batches one after another.
   *
   * Each batch starts inside the previous batch's continuation, so the futures don't all begin when this is called.
   *
   * @param items     Items to process; order is preserved in the result.
   * @param batchSize How many to run concurrently. Must be positive.
   * @param work      What to run per item.
   * @return          One result per item, in the order given.
   */
  def inBatches[A, B](items: Seq[A], batchSize: Int)(work: A => Future[B])(using
      ec: ExecutionContext
  ): Future[Seq[B]] = {
    require(batchSize > 0, s"Batch size must be positive, got $batchSize")
    items.grouped(batchSize).foldLeft(Future.successful(Seq.empty[B])) { (soFar, batch) =>
      soFar.flatMap(done => Future.sequence(batch.map(work)).map(done ++ _))
    }
  }

  /**
   * Runs `work` over `items` with at most `limit` running at once, starting the next item the moment one finishes.
   *
   * Unlike [[inBatches]], no item waits on a slow neighbour and `limit` stays in flight throughout: a steadier load.
   *
   * @param items Items to process; order is preserved in the result.
   * @param limit How many to run at once. Must be positive.
   * @param work  What to run per item.
   * @return      One result per item, in the order given. Fails if any item fails, and starts no more after that.
   */
  def atMostAtOnce[A, B](items: Seq[A], limit: Int)(work: A => Future[B])(using
      ec: ExecutionContext
  ): Future[Seq[B]] = {
    require(limit > 0, s"Limit must be positive, got $limit")
    val indexed = items.toIndexedSeq
    val next    = AtomicInteger(0)

    // A lane takes the next unclaimed item each time it finishes one, so there is never more in flight than lanes.
    def lane(done: List[(Int, B)]): Future[List[(Int, B)]] = {
      val i = next.getAndIncrement()
      if (i >= indexed.size) Future.successful(done)
      else
        Future.delegate(work(indexed(i))).transformWith {
          case Success(result) => lane((i, result) :: done)
          case Failure(e)      =>
            next.set(indexed.size) // Nothing left to claim, so every lane stops after the item it is on.
            Future.failed(e)
        }
    }
    Future.sequence(Seq.fill(limit.min(indexed.size))(lane(Nil))).map(_.flatten.sortBy(_._1).map(_._2))
  }
}
