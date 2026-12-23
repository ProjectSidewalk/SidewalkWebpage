package util

/** SQL for specs that need a real label the public API serves, rather than one it hides. */
object ApiVisibleLabels {

  /**
   * The `FROM` and `WHERE` of a query over the labels `/v3/api/rawLabels` serves: the same joins and filters as the
   * API, so a spec never picks a label it leaves out (a fresh tutorial label, say). Append ` AND ...` to narrow it.
   */
  val positionedFromWhere: String =
    """FROM label
       INNER JOIN label_point ON label.label_id = label_point.label_id
       INNER JOIN osm_way_street_edge_primary ON label.street_edge_id = osm_way_street_edge_primary.street_edge_id
       INNER JOIN street_edge_region ON label.street_edge_id = street_edge_region.street_edge_id
       INNER JOIN audit_task ON label.audit_task_id = audit_task.audit_task_id
       INNER JOIN pano_data ON label.pano_id = pano_data.pano_id
       INNER JOIN user_stat ON label.user_id = user_stat.user_id
       WHERE label_point.geom IS NOT NULL
         AND label.deleted = FALSE
         AND label.tutorial = FALSE
         AND user_stat.excluded = FALSE
         AND label.street_edge_id <> (SELECT tutorial_street_edge_id FROM config)
         AND audit_task.street_edge_id <> (SELECT tutorial_street_edge_id FROM config)"""
}
