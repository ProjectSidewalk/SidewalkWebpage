/**
 * Decides when a street is done and what comes next: after each landing it credits the pano to the street, ends a
 * street that's been walked, hands over the next one or asks the labeler to finish here before a jump, makes the
 * jump, and says when a street dead-ends unfinished or the streets run out.
 */

import { TaskContainer } from './TaskContainer.js';
import { ForwardCrumbs } from '../navigation/ForwardCrumbs.js';
import { PanoViewer } from '../../common/pano-viewer/PanoViewer.js';
/** @typedef {import('../Main.js').ExploreConfig} ExploreConfig */
/** @typedef {import('../alert/JumpAlert.js').JumpAlert} JumpAlert */
/** @typedef {import('../mission/Mission.js').Mission} Mission */
/** @typedef {import('../mission/MissionContainer.js').MissionContainer} MissionContainer */
/** @typedef {import('../mission/MissionModel.js').MissionModel} MissionModel */
/** @typedef {import('../navigation/NavigationService.js').NavigationService} NavigationService */
/** @typedef {import('../panorama/PanoManager.js').PanoManager} PanoManager */
/** @typedef {import('../region/RegionModel.js').RegionModel} RegionModel */
/** @typedef {import('../navigation/StreetSweep.js').StreetSweep} StreetSweep */
/** @typedef {import('./Task.js').Task} Task */
/** @typedef {import('../data/Tracker.js').Tracker} Tracker */

export class StreetProgress {
  /**
   * How near its end a landing must be to walk a street out (meters): the search radius, since from any nearer the
   * next search would find panos of the street beyond. Credit is the coverage rule's call, not this (#4640).
   */
  static #END_OF_STREET_THRESHOLD = PanoViewer.SEARCH_RADIUS_M;

  #config;
  #regionModel;
  #missionModel;
  #missionContainer;
  #taskContainer;
  #panoManager;
  #navigationService;
  #streetSweep;
  #jumpAlert;
  #tracker;

  #labelBeforeJumpArmed = false;

  #deadEnd = false;

  /** @type {string[]} Panos whose links the walk skips; see onSkippedLinksChanged. */
  #skippedLinks = [];

  /** @type {Mission | undefined} The mission the street being left is filed under when the jump finishes it. */
  #missionJump = undefined;

  /** @type {Array<(armed: boolean) => void>} */
  #labelBeforeJumpListeners = [];

  /** @type {Array<(atDeadEnd: boolean) => void>} */
  #deadEndListeners = [];

  /** @type {Array<(panoIds: string[]) => void>} */
  #skippedLinksListeners = [];

  /** @type {Array<() => void>} */
  #routeEndReachedListeners = [];

  /** @type {Array<() => void>} */
  #regionExhaustedListeners = [];

  /**
   * @param {ExploreConfig} config
   * @param {RegionModel} regionModel - Marked complete when the streets run out.
   * @param {MissionModel} missionModel - Told of progress after each landing.
   * @param {MissionContainer} missionContainer - Whose current mission a finished street is filed under.
   * @param {TaskContainer} taskContainer - The streets being walked.
   * @param {PanoManager} panoManager - Where the labeler stands, and which way they face after a jump.
   * @param {NavigationService} navigationService - Whose landings may end a street, and which makes the jump.
   * @param {StreetSweep} streetSweep - Says when a street walked out of imagery or the streets ran out; files a
   *   street seen too little of.
   * @param {JumpAlert} jumpAlert - The tip shown after a jump.
   * @param {Tracker} tracker
   */
  constructor(config, regionModel, missionModel, missionContainer, taskContainer, panoManager, navigationService,
    streetSweep, jumpAlert, tracker) {
    this.#config = config;
    this.#regionModel = regionModel;
    this.#missionModel = missionModel;
    this.#missionContainer = missionContainer;
    this.#taskContainer = taskContainer;
    this.#panoManager = panoManager;
    this.#navigationService = navigationService;
    this.#streetSweep = streetSweep;
    this.#jumpAlert = jumpAlert;
    this.#tracker = tracker;

    navigationService.onLanded(() => this.#afterLanding());
    // A move to the next street can land nowhere, which would leave the old street's dead end standing.
    taskContainer.onCurrentTaskChanged(() => this.#forgetStanding());
    streetSweep.onStreetWalkedOut((task) => this.#endStreet(task, missionContainer.getCurrentMission()));
    streetSweep.onStreetsRanOut(() => this.#streetsRanOut());
  }

  /**
   * Told when the "finish labeling here before jumping" prompt goes up (true) or down (false).
   * @param {(armed: boolean) => void} listener
   */
  onLabelBeforeJumpChanged(listener) {
    this.#labelBeforeJumpListeners.push(listener);
  }

  /**
   * Told when the labeler reaches (true) or leaves (false) a dead end: a street's end, too little of it seen to
   * finish, no pano further down. Links there only pace between its last panos, so a step must be the search (#6096).
   * @param {(atDeadEnd: boolean) => void} listener
   */
  onDeadEndChanged(listener) {
    this.#deadEndListeners.push(listener);
  }

  /**
   * Told which panos the links the walk skips lead to, and none once the labeler moves on. They are the links that
   * hop down the street past panos the walk's own search can reach: Street View links one drive's panos straight
   * over another's, and the ground between would go unseen and leave the street unfinishable (#6096).
   * @param {(panoIds: string[]) => void} listener
   */
  onSkippedLinksChanged(listener) {
    this.#skippedLinksListeners.push(listener);
  }

  /**
   * Told when a route's last reachable pano is reached.
   * @param {() => void} listener
   */
  onRouteEndReached(listener) {
    this.#routeEndReachedListeners.push(listener);
  }

  /**
   * Told when a region has no streets left.
   * @param {() => void} listener
   */
  onRegionExhausted(listener) {
    this.#regionExhaustedListeners.push(listener);
  }

  /** @returns {boolean} Whether the "finish labeling here before jumping" prompt is up. */
  isLabelBeforeJumpArmed() {
    return this.#labelBeforeJumpArmed;
  }

  /** @returns {boolean} Whether the labeler stands at a dead end; see onDeadEndChanged. */
  isAtDeadEnd() {
    return this.#deadEnd;
  }

  /** @param {boolean} atDeadEnd - Whether the labeler stands at a dead end. */
  #setDeadEnd(atDeadEnd) {
    if (this.#deadEnd === atDeadEnd) return;
    this.#deadEnd = atDeadEnd;
    this.#deadEndListeners.forEach((listener) => listener(atDeadEnd));
  }

  /** @returns {string[]} Panos whose links the walk skips from here; see onSkippedLinksChanged. */
  skippedLinks() {
    return this.#skippedLinks;
  }

  /** Checks the pano the page opened on as a landing is checked: no move led there. Needs the streets loaded. */
  checkStartingPano() {
    if (this.#config.isExploreAddressMode || this.#config.isOnboarding) return;
    this.#checkStanding();
  }

  /** Works out which steps the pano stood on offers, and bars walking until that is known. */
  #checkStanding() {
    const task = this.#taskContainer.getCurrentTask();
    const checks = Promise.all([this.#settleLastPano(task), this.#judgeLinks(task)])
      .catch((err) => console.error('Could not check which steps this pano offers:', err));
    this.#navigationService.holdWalkUntil(checks);
  }

  /** Drops the dead end and the skipped links: both belong to one pano on one street. */
  #forgetStanding() {
    this.#setDeadEnd(false);
    this.#setSkippedLinks([]);
  }

  /** @param {string[]} panoIds - Panos whose links to skip; empty for none. */
  #setSkippedLinks(panoIds) {
    const unchanged = panoIds.length === this.#skippedLinks.length
      && panoIds.every((panoId) => this.#skippedLinks.includes(panoId));
    if (unchanged) return;
    this.#skippedLinks = panoIds;
    this.#skippedLinksListeners.forEach((listener) => listener(panoIds));
  }

  /** @param {boolean} armed - Whether the "finish labeling here before jumping" prompt is up. */
  #setLabelBeforeJumpState(armed) {
    this.#labelBeforeJumpArmed = armed;
    this.#labelBeforeJumpListeners.forEach((listener) => listener(armed));
  }

  /**
   * Finishes the current street and moves to the one the prompt was for, or else the next in line.
   * @returns {Promise<void>}
   */
  async jumpToANewTask() {
    // Free exploration (#4451) has no next street to jump to.
    if (this.#config.isExploreAddressMode) return;

    const landed = await this.#navigationService.moveToNextStreet(() => {
      const mission = this.#missionJump || this.#missionContainer.getCurrentMission();
      const currentTask = this.#taskContainer.getCurrentTask();
      // A street given up on when the prompt went up was reported then; finishing it now would credit it (#4922).
      if (!currentTask.wasGivenUpOnImagery()) {
        this.#taskContainer.endTask(currentTask);
        mission.pushATaskToTheRoute(currentTask);
      }
      this.#setLabelBeforeJumpState(false);

      const task = this.#taskContainer.getNextTaskAfterJump() || this.#taskContainer.nextTask(currentTask);
      this.#taskContainer.setCurrentTask(task);
      this.#taskContainer.setNextTaskAfterJump(null);
    });
    if (!landed) return;

    // Read again: the move may have passed a street with no imagery.
    const landedOn = this.#taskContainer.getCurrentTask();
    this.#panoManager.turnTo(landedOn.headingAlongRoute(this.#panoManager.getPosition()));
    this.#jumpAlert.onClickJumpMessage();
  }

  /** Credits the pano to its street, ends the street at its end, updates progress, and preloads the next move. */
  #afterLanding() {
    const position = this.#panoManager.getPosition();
    const region = this.#regionModel.currentRegion();
    const currentMission = this.#missionContainer.getCurrentMission();

    try {
      this.#forgetStanding();
      if (this.#config.isExploreAddressMode) {
        // Free exploration has no end-of-street: each pano is credited to the street it is on (#5733).
        this.#taskContainer.recordExploreMove(position);
      } else if (!this.#config.isOnboarding && this.#taskContainer.tasksLoaded()) {
        const task = this.#taskContainer.getCurrentTask();
        if (task) task.recordVisit(position);
        // Reaching the end alone doesn't end a street (#5669): a short street's first pano can already be within the
        // threshold, and a hopped hole leaves the end reached with most of it unseen. Walking on finds the rest, or
        // the search runs out and the sweep reports the street.
        if (task && task.isAtEnd(position, StreetProgress.#END_OF_STREET_THRESHOLD) && task.isCoveredEnough()) {
          // On a route's short last street, the end threshold can end the route well before its last pano (#4640),
          // so wait until most of it is walked; running out of imagery ends it otherwise.
          const finalRouteStreet = this.#regionModel.isRoute && !this.#taskContainer.nextTask(task);
          const streetLen = task.lineDistance({ units: 'meters' });
          const walkedMostOfStreet = streetLen > 0
            && task.getDistanceFromStart(position, { units: 'meters' }) / streetLen >= 0.9;
          if (!finalRouteStreet || walkedMostOfStreet) {
            this.#endStreet(task, currentMission);
          }
        }
        this.#taskContainer.updateCurrentTask();
        this.#checkStanding();
      }
      this.#missionModel.updateMissionProgress(currentMission, region);
    } finally {
      this.#preloadNextMove();
    }
  }

  /**
   * Settles a street on arrival at its last pano, where no step gets further down it (#5918, #6096): one seen enough
   * ends here, and the end of one seen too little becomes a dead end. Left alone while a pano lies ahead, the lookup
   * fails, a link leads on from a street seen enough, or the step's link gets further down it or can't be placed.
   * @param {?Task} task - The street being walked.
   * @returns {Promise<void>}
   */
  async #settleLastPano(task) {
    if (!task || this.#labelBeforeJumpArmed) return;
    const seenEnough = task.isCoveredEnough();
    let panoId;
    try {
      const position = this.#panoManager.getPosition();
      // Short of the street's end a link can still lead on, through imagery the search can't place on the street.
      if (!seenEnough && !task.isAtEnd(position, StreetProgress.#END_OF_STREET_THRESHOLD)) return;
      // "No pano ahead" has to be an answer the provider can be held to.
      if (this.#panoManager.panoViewer.findPanoNearCanMiss()) return;
      panoId = this.#panoManager.getPanoId();
      const viewer = this.#panoManager.panoViewer;
      const links = viewer.getLinkedPanos();
      const forward = links[ForwardCrumbs.stepLinkIndex(links, task.headingAlongRoute(position))];
      if (seenEnough && forward) return;
      if (await this.#streetSweep.findLanding(task)) return;
      // The search can miss a pano a link reaches. A step that gets further down the street can't pace, so it stays,
      // as does one nobody could place: it may lead on.
      if (forward) {
        const placed = (await viewer.getLinkedPanoPositions()).find((link) => link.panoId === forward.panoId);
        if (!placed || task.advancesWalk(task.walkPosition(placed))) return;
      }
    } catch {
      return;
    }
    // The lookup takes a moment: the labeler may have moved on, or be mid-move, which ends the street itself.
    if (this.#navigationService.isMoving()) return;
    if (this.#panoManager.getPanoId() !== panoId || this.#taskContainer.getCurrentTask() !== task) return;
    if (!seenEnough) {
      this.#setDeadEnd(true);
      return;
    }
    try {
      const mission = this.#missionContainer.getCurrentMission();
      this.#endStreet(task, mission);
      // The landing's own progress update and preload ran before the street ended.
      this.#missionModel.updateMissionProgress(mission, this.#regionModel.currentRegion());
      this.#preloadNextMove();
    } catch (err) {
      console.error('Could not end the street on its last pano:', err);
    }
  }

  /**
   * Skips every link that hops past panos the walk can reach (onSkippedLinksChanged). With no nearer pano to step
   * to, or a link nobody could place, a link stays a way on.
   * @param {?Task} task - The street being walked.
   * @returns {Promise<void>} Never rejects.
   */
  async #judgeLinks(task) {
    if (!task || this.#labelBeforeJumpArmed) return;
    try {
      const position = this.#panoManager.getPosition();
      const panoId = this.#panoManager.getPanoId();
      const far = (await this.#panoManager.panoViewer.getLinkedPanoPositions())
        .map((link) => ({ panoId: link.panoId, target: task.walkPosition(link) }))
        .filter((link) => task.hopLeavesGap(position, link.target));
      if (far.length === 0) return;

      const landing = await this.#streetSweep.findLanding(task);
      if (!landing) return;
      const alongM = (latLng) => task.getDistanceFromStart(latLng, { units: 'meters' });
      const skipped = far.filter((link) => link.panoId !== landing.panoId && alongM(landing) < alongM(link.target));
      // The lookups take a moment: the labeler may have moved on, or be mid-move.
      if (this.#navigationService.isMoving()) return;
      if (this.#panoManager.getPanoId() !== panoId || this.#taskContainer.getCurrentTask() !== task) return;
      this.#setSkippedLinks(skipped.map((link) => link.panoId));
      for (const link of skipped) {
        this.#tracker.push('FarLinkSkipped', {
          linkPanoId: link.panoId,
          hopM: Math.round(alongM(link.target) - alongM(position)),
          landingPanoId: landing.panoId,
        });
      }
    } catch (err) {
      console.warn('Could not check the links ahead for a skipped stretch:', err);
    }
  }

  /**
   * Ends a street the labeler has seen enough of. A joining next street is handed over now; otherwise the labeler is
   * asked to finish here first.
   * @param {Task} task - The street being ended.
   * @param {Mission} mission - The mission it's filed under.
   */
  #endStreet(task, mission) {
    if (this.#labelBeforeJumpArmed) return;

    this.#missionJump = mission;
    const nextTask = this.#taskContainer.nextTask(task);
    const connected = Boolean(nextTask) && this.#continuesInto(task, nextTask);

    // Before a jump, or at the very end, this is their last chance to label here, so ask first.
    if (this.#regionModel.isRouteOrRegionComplete() || !connected) {
      if (!nextTask) {
        this.#regionModel.setComplete();
        // Regions finish with a compass click instead.
        if (this.#regionModel.isRoute) this.#routeEndReachedListeners.forEach((listener) => listener());
      } else {
        if (!connected) this.#taskContainer.setNextTaskAfterJump(nextTask);
        this.#panoManager.panoViewer.clearPrefetchCache();
        this.#streetSweep.prefetchAlongStreet(nextTask.getGeoJSON());
      }

      this.#tracker.push('LabelBeforeJump_ShowMsg');
      this.#setLabelBeforeJumpState(true);
    } else {
      if (!task.wasGivenUpOnImagery()) {
        this.#taskContainer.endTask(task);
        mission.pushATaskToTheRoute(task);
      }
      this.#taskContainer.setCurrentTask(nextTask);
      // The pano at the junction shows the next street's start too; the first landing on it is a window further on.
      nextTask.recordVisit(this.#panoManager.getPosition());
    }
  }

  /**
   * Whether finishing `task` carries the labeler straight onto `nextTask` with no jump.
   *
   * On a planned walk (#5526) the plan fixed which end of `nextTask` is its start, so only that end (or, for a
   * part-walked street, its furthest point reached) counts: accepting its far end as well, as isConnectedTo does, would
   * switch seamlessly onto a street that begins a block away, and the first move would teleport the labeler there
   * unannounced.
   *
   * @param {Task} task - The street being finished.
   * @param {Task} nextTask - The street chosen to follow it.
   * @returns {boolean}
   */
  #continuesInto(task, nextTask) {
    if (!this.#taskContainer.hasWalkPlan()) {
      return task.isConnectedTo(nextTask, TaskContainer.CONNECTED_TASK_KM, { units: 'kilometers' });
    }
    return !TaskContainer.isJump(task, nextTask);
  }

  /** The last street had no imagery, so the route or region is done where the labeler stands. */
  #streetsRanOut() {
    this.#regionModel.setComplete();
    // A route ends the normal way (look around, then finish) rather than jumping straight to the modal (#5008).
    if (this.#regionModel.isRoute) {
      this.#routeEndReachedListeners.forEach((listener) => listener());
    } else {
      this.#regionExhaustedListeners.forEach((listener) => listener());
    }
  }

  /** Pre-downloads where the next forward move will land. */
  #preloadNextMove() {
    // Best-effort: a bad guess must never break a landing.
    try {
      if (!this.#taskContainer.tasksLoaded()) return;
      if (this.#navigationService.walking.isHeld()) return;

      // With the jump prompt up, the next move is the jump, so preload the street it goes to (none at the end).
      const targetTask = this.#labelBeforeJumpArmed
        ? this.#taskContainer.getNextTaskAfterJump()
        : this.#taskContainer.getCurrentTask();
      if (targetTask) this.#streetSweep.preloadAhead(targetTask);
    } catch (err) {
      console.warn('Failed to preload the next move target:', err);
    }
  }
}
