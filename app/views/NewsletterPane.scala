package views

/** What the newsletter archive's content pane shows beside its list of issues (#6083). */
enum NewsletterPane {

  /** An issue, shown in a frame. `id` has passed the id check and the bucket holds a page for it. */
  case Issue(id: String)

  /** Nothing has been published yet. */
  case Empty

  /** The bucket couldn't be reached, or the newest listed issue has no page. */
  case Unavailable
}
