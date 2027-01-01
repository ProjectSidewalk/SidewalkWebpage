/** Entry for the newsletter archive (newsletter/index.scala.html): the phone menu and the issue frame's sizing. */
import { initSidebarDisclosure } from '../common/sidebarDisclosure.js';
import { util } from '../common/utilities.js';
import { fitIssueFrame } from '../newsletter/issueFrame.js';
import '../../css/components/page-shell.css';
import '../../css/pages/newsletter.css';

util.onDomReady(() => {
  initSidebarDisclosure();
  const frame = /** @type {?HTMLIFrameElement} */ (document.querySelector('.newsletter-frame'));
  if (frame) fitIssueFrame(frame);
});
