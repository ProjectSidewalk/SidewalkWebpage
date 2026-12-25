package models.label

import com.google.inject.ImplementedBy
import models.utils.MyPostgresProfile
import models.utils.MyPostgresProfile.api.*
import play.api.db.slick.{DatabaseConfigProvider, HasDatabaseConfigProvider}

import java.time.OffsetDateTime
import javax.inject.*
import scala.concurrent.ExecutionContext

/**
 * A label the AI server couldn't assess.
 *
 * @param timestamp When it last failed.
 * @param retryable True when it may work another night, false when the label is shut out for good.
 */
case class LabelAiFailure(labelId: Int, reason: String, timestamp: OffsetDateTime, retryable: Boolean)

class LabelAiFailureTableDef(tag: Tag) extends Table[LabelAiFailure](tag, "label_ai_failure") {
  def labelId: Rep[Int]   = column[Int]("label_id", O.PrimaryKey)
  def reason: Rep[String] = column[String]("reason")
  // DEFAULT now() in the DB (O.Default holds a value, not an expression).
  def timestamp: Rep[OffsetDateTime] = column[OffsetDateTime]("timestamp")
  def retryable: Rep[Boolean]        = column[Boolean]("retryable", O.Default(false))

  def * = (labelId, reason, timestamp, retryable).mapTo[LabelAiFailure]

  def label = foreignKey("label_ai_failure_label_id_fkey", labelId, TableQuery[LabelTableDef])(_.labelId)
}

@ImplementedBy(classOf[LabelAiFailureTable])
trait LabelAiFailureTableRepository {}

@Singleton
class LabelAiFailureTable @Inject() (protected val dbConfigProvider: DatabaseConfigProvider)(using
    val ec: ExecutionContext
) extends LabelAiFailureTableRepository
    with HasDatabaseConfigProvider[MyPostgresProfile] {

  val labelAiFailures = TableQuery[LabelAiFailureTableDef]

  /**
   * Records that the AI can never assess a label, so it isn't sent again. Replaces a retryable failure.
   * @param labelId The label that the AI API could not assess
   * @param reason A short description of why the failure is permanent (e.g., "Failed to fetch")
   */
  def savePermanent(labelId: Int, reason: String): DBIO[Int] =
    labelAiFailures.insertOrUpdate(LabelAiFailure(labelId, reason, OffsetDateTime.now, retryable = false))

  /**
   * Records a failure that may pass, which puts the label behind the ones not tried yet. Leaves a permanent failure as
   * it is.
   * @param labelId The label that the AI API could not assess
   * @param reason What went wrong
   */
  def saveRetryable(labelId: Int, reason: String): DBIO[Int] =
    sqlu"""INSERT INTO label_ai_failure (label_id, reason, timestamp, retryable)
           VALUES ($labelId, $reason, now(), TRUE)
           ON CONFLICT (label_id) DO UPDATE SET reason = EXCLUDED.reason, timestamp = EXCLUDED.timestamp
           WHERE label_ai_failure.retryable"""

  /** Forgets a label's retryable failure, now that the AI has assessed it. */
  def deleteRetryable(labelId: Int): DBIO[Int] =
    labelAiFailures.filter(failure => failure.labelId === labelId && failure.retryable).delete
}
