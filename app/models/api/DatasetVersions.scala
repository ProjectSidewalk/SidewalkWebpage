package models.api

/** The versions `/v3/api/dataset` reports (#5055), each bumped by hand in the commit that changes what it numbers. */
object DatasetVersions {

  /** The label types and their tags. `DatasetVersionsSpec` fails until a change to them comes with a bump. */
  val taxonomy: String = "1"

  /** The tutorial and labeling guide. Bump it when a change makes people label differently, not for a rewording. */
  val labelingProtocol: String = "1"

  /** How labels are grouped into clusters (`scripts/label_clustering.py`). Bump it when the grouping rule changes. */
  val clustering: String = "1"

  /** The grouping rule [[clustering]] numbers, in words. */
  val clusteringAlgorithm: String =
    "complete-linkage hierarchical clustering on haversine distance, per region and label type; " +
      "labels one user placed on one panorama never share a cluster"
}
