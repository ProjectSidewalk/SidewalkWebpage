/**
 * What StreetProgress decides at the end of a street (#5840): when the "finish labeling here before jumping" prompt
 * goes up and what it arms, how the route or region is declared done, what the jump the prompt leads to does, and the
 * best-effort preload of the next move around all of it. Its collaborators are fakes; the one piece of geometry, the
 * gap between two streets under a planned walk, is measured on real coordinates.
 */

import * as turf from '@turf/turf';
import { loadModules } from './loader.js';
import { fakeGate, fakePanoManager, fakeTracker } from './fakes.js';

const ORIGIN = [-122.33, 47.6];

/** The point `eastM` east of ORIGIN, as {lat, lng}. */
function at(eastM) {
  const [lng, lat] = turf.destination(turf.point(ORIGIN), eastM / 1000, 90).geometry.coordinates;
  return { lat, lng };
}

/**
 * A street as StreetProgress reads it.
 * @param {number} id - Street id.
 * @param {object} [options] - `atEnd` and `coveredEnough` for the end-of-street test, `givenUp`, `connected` (what
 *     isConnectedTo answers), `startM`/`endM` for the gap a planned walk measures, and `walkedFraction`.
 */
function makeTask(id, { atEnd = false, coveredEnough = true, givenUp = false, connected = true, startM = 0,
  endM = 100, walkedFraction = 1 } = {}) {
  return {
    id,
    isAtEnd: () => atEnd,
    isCoveredEnough: () => coveredEnough,
    wasGivenUpOnImagery: () => givenUp,
    isConnectedTo: () => connected,
    recordVisit: vi.fn(),
    getGeoJSON: () => ({ id }),
    getEndCoordinate: () => at(endM),
    getEntryCoordinate: () => at(startM),
    lineDistance: () => endM - startM,
    getDistanceFromStart: () => (endM - startM) * walkedFraction,
    headingAlongRoute: () => 45,
    walkPosition: (position) => position,
    hopLeavesGap: () => false,
    advancesWalk: () => false,
  };
}

describe('StreetProgress', () => {
  let progress;
  let config;
  let regionModel;
  let missionModel;
  let mission;
  let taskContainer;
  let viewer;
  let panoManager;
  let nav;
  let sweep;
  let jumpAlert;
  let tracker;
  let listeners;
  let current;
  let next;
  let landed;

  beforeEach(async () => {
    const { StreetProgress } = await loadModules('frontend/js/explore/task/StreetProgress.js');
    config = { isExploreAddressMode: false, isOnboarding: false };
    regionModel = {
      currentRegion: () => ({ id: 7 }), isRoute: false, isRouteOrRegionComplete: () => false, setComplete: vi.fn(),
    };
    missionModel = { updateMissionProgress: vi.fn() };
    mission = { pushATaskToTheRoute: vi.fn() };
    current = makeTask(1);
    next = makeTask(2, { startM: 100, endM: 200 });
    landed = true;
    taskContainer = {
      tasksLoaded: () => true,
      getCurrentTask: () => current,
      nextTask: vi.fn(() => next),
      endTask: vi.fn(),
      setCurrentTask: vi.fn((task) => { current = task; }),
      nextAfterJump: null,
      getNextTaskAfterJump: () => taskContainer.nextAfterJump,
      setNextTaskAfterJump: vi.fn((task) => { taskContainer.nextAfterJump = task; }),
      updateCurrentTask: vi.fn(),
      recordExploreMove: vi.fn(),
      hasWalkPlan: () => false,
      onCurrentTaskChanged: (listener) => { listeners.streetChanged = listener; },
    };
    viewer = {
      getPosition: () => at(100),
      getPanoId: () => 'pano-here',
      clearPrefetchCache: vi.fn(),
      findPanoNearCanMiss: () => false,
      getLinkedPanos: () => [],
      getLinkedPanoPositions: async () => viewer.getLinkedPanos().map((link) => ({ ...link, ...at(110) })),
    };
    panoManager = fakePanoManager(viewer, { turnTo: vi.fn() });
    listeners = {};
    nav = {
      walking: fakeGate(),
      moving: false,
      isMoving: () => nav.moving,
      onLanded: (listener) => { listeners.landed = listener; },
      holdWalkUntil: vi.fn(),
      moveToNextStreet: vi.fn(async (switchStreet) => {
        switchStreet();
        return landed;
      }),
    };
    sweep = {
      onStreetWalkedOut: (listener) => { listeners.walkedOut = listener; },
      onStreetsRanOut: (listener) => { listeners.ranOut = listener; },
      prefetchAlongStreet: vi.fn(),
      preloadAhead: vi.fn(),
    };
    jumpAlert = { onClickJumpMessage: vi.fn() };
    tracker = fakeTracker();
    progress = new StreetProgress(config, regionModel, missionModel, { getCurrentMission: () => mission },
      taskContainer, panoManager, nav, sweep, jumpAlert, tracker);
  });

  /** @returns {Promise<unknown>|undefined} What walking was last told to wait on: the standing pano's checks. */
  const checksAnswered = () => nav.holdWalkUntil.mock.lastCall?.[0];

  /** Lands at the end of the current street, with the next street a jump away. */
  const landAtEndBeforeJump = () => {
    current = makeTask(1, { atEnd: true, connected: false });
    next = makeTask(2, { startM: 300, endM: 400 });
    listeners.landed();
  };

  describe('reaching the end of a street', () => {
    it('asks the labeler to finish here first when the next street is a jump away, and readies the jump', () => {
      const armed = vi.fn();
      progress.onLabelBeforeJumpChanged(armed);

      landAtEndBeforeJump();

      expect(progress.isLabelBeforeJumpArmed()).toBe(true);
      expect(armed).toHaveBeenCalledWith(true);
      expect(tracker.push).toHaveBeenCalledWith('LabelBeforeJump_ShowMsg');
      expect(taskContainer.setNextTaskAfterJump).toHaveBeenCalledWith(next);
      expect(taskContainer.endTask).not.toHaveBeenCalled();
      // The street is prefetched now, so the jump lands without waiting on the network.
      expect(viewer.clearPrefetchCache).toHaveBeenCalled();
      expect(sweep.prefetchAlongStreet).toHaveBeenCalledWith(next.getGeoJSON());
      // With the prompt up, the next move is the jump, so that is what gets preloaded.
      expect(sweep.preloadAhead).toHaveBeenLastCalledWith(next);
    });

    it('asks only once while the prompt is up', () => {
      landAtEndBeforeJump();
      listeners.landed();

      expect(tracker.push.mock.calls.filter(([name]) => name === 'LabelBeforeJump_ShowMsg')).toHaveLength(1);
      expect(taskContainer.nextTask).toHaveBeenCalledTimes(1);
    });

    it('declares a region done on its last street and still asks the labeler to finish here', () => {
      const exhausted = vi.fn();
      const routeEnd = vi.fn();
      progress.onRegionExhausted(exhausted);
      progress.onRouteEndReached(routeEnd);
      current = makeTask(1, { atEnd: true });
      next = null;

      listeners.landed();

      expect(regionModel.setComplete).toHaveBeenCalled();
      expect(progress.isLabelBeforeJumpArmed()).toBe(true);
      expect(taskContainer.setNextTaskAfterJump).not.toHaveBeenCalled();
      expect(sweep.prefetchAlongStreet).not.toHaveBeenCalled();
      // Regions finish with a compass click; neither end listener fires here.
      expect(routeEnd).not.toHaveBeenCalled();
      expect(exhausted).not.toHaveBeenCalled();
      // Nothing to jump to, so nothing to preload.
      expect(sweep.preloadAhead).not.toHaveBeenCalled();
    });

    it('tells the mission a route\'s last street is done once most of it is walked', () => {
      const routeEnd = vi.fn();
      progress.onRouteEndReached(routeEnd);
      regionModel.isRoute = true;
      current = makeTask(1, { atEnd: true, walkedFraction: 0.95 });
      next = null;

      listeners.landed();

      expect(regionModel.setComplete).toHaveBeenCalled();
      expect(routeEnd).toHaveBeenCalled();
    });

    it('still asks before a connected street when the route is already complete', () => {
      regionModel.isRouteOrRegionComplete = () => true;
      current = makeTask(1, { atEnd: true });

      listeners.landed();

      expect(progress.isLabelBeforeJumpArmed()).toBe(true);
      expect(taskContainer.setNextTaskAfterJump).not.toHaveBeenCalled();
      expect(sweep.prefetchAlongStreet).toHaveBeenCalledWith(next.getGeoJSON());
    });

    it('switches straight onto a connected street, crediting the junction pano to it', () => {
      current = makeTask(1, { atEnd: true });
      const ending = current;

      listeners.landed();

      expect(taskContainer.endTask).toHaveBeenCalledWith(ending);
      expect(mission.pushATaskToTheRoute).toHaveBeenCalledWith(ending);
      expect(taskContainer.setCurrentTask).toHaveBeenCalledWith(next);
      expect(next.recordVisit).toHaveBeenCalledWith(at(100));
      expect(progress.isLabelBeforeJumpArmed()).toBe(false);
    });

    it('switches off a street given up on without finishing it', () => {
      current = makeTask(1, { atEnd: true, givenUp: true });

      listeners.landed();

      expect(taskContainer.endTask).not.toHaveBeenCalled();
      expect(taskContainer.setCurrentTask).toHaveBeenCalledWith(next);
    });

    it('measures the gap to the planned next street, not to either of its ends, under a planned walk', () => {
      // The plan enters street 2 at its far end, 300 m away; its near end touches street 1, so isConnectedTo would
      // call it connected and switch the labeler onto a street that begins a block away.
      taskContainer.hasWalkPlan = () => true;
      current = makeTask(1, { atEnd: true });
      next = makeTask(2, { connected: true, startM: 400, endM: 100 });

      listeners.landed();

      expect(progress.isLabelBeforeJumpArmed()).toBe(true);
      expect(taskContainer.setNextTaskAfterJump).toHaveBeenCalledWith(next);
    });

    it('is also reached when the street walks out of imagery after enough was seen', () => {
      current = makeTask(1, { connected: false });

      listeners.walkedOut(current);

      expect(progress.isLabelBeforeJumpArmed()).toBe(true);
    });
  });

  describe('landing on the last pano the walk can reach (#5918)', () => {
    /** Lands mid-street, a jump from the next one, with `links` leading off and `landing` as the walk's next stop. */
    const landWith = async (links, landing) => {
      next = makeTask(2, { startM: 300, endM: 400, connected: false });
      current.isConnectedTo = () => false;
      viewer.getPanoId = () => 'pano-here';
      viewer.getLinkedPanos = () => links;
      sweep.findLanding = typeof landing === 'function' ? landing : async () => landing;
      listeners.landed();
      await new Promise((resolve) => setTimeout(resolve));
    };

    it('asks the labeler to finish here straight away, with no step that goes nowhere', async () => {
      await landWith([{ panoId: 'pano-behind', heading: 225 }], null);
      expect(progress.isLabelBeforeJumpArmed()).toBe(true);
    });

    it('waits while a pano is still ahead', async () => {
      await landWith([], { panoId: 'pano-ahead' });
      expect(progress.isLabelBeforeJumpArmed()).toBe(false);
    });

    it('waits while a link still leads on', async () => {
      await landWith([{ panoId: 'pano-on', heading: 45 }], null);
      expect(progress.isLabelBeforeJumpArmed()).toBe(false);
    });

    it('leaves a street not seen enough alone short of its end, where a link may still lead on', async () => {
      current = makeTask(1, { coveredEnough: false });
      await landWith([], null);
      expect(progress.isLabelBeforeJumpArmed()).toBe(false);
      expect(progress.isAtDeadEnd()).toBe(false);
    });

    it('does nothing when the lookup went unanswered', async () => {
      await landWith([], async () => { throw new Error('provider down'); });
      expect(progress.isLabelBeforeJumpArmed()).toBe(false);
    });

    it('leaves the street to a move already in flight, which ends it itself', async () => {
      await landWith([], async () => {
        nav.moving = true;
        return null;
      });
      expect(progress.isLabelBeforeJumpArmed()).toBe(false);
    });

    it('brings the mission progress up to date once the street has ended', async () => {
      await landWith([], null);
      expect(missionModel.updateMissionProgress).toHaveBeenCalledTimes(2);
    });

    it('preloads the street the jump goes to, now that the next move is the jump', async () => {
      await landWith([], null);
      expect(sweep.preloadAhead).toHaveBeenLastCalledWith(next);
    });

    it('keeps a failure while ending the street from escaping unhandled', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      missionModel.updateMissionProgress.mockImplementationOnce(() => {}).mockImplementationOnce(() => {
        throw new Error('progress bar gone');
      });
      await landWith([], null);
      expect(console.error).toHaveBeenCalledWith('Could not end the street on its last pano:', expect.any(Error));
    });

    it('never ends a street on a lookup that can miss panos (infra3d)', async () => {
      viewer.findPanoNearCanMiss = () => true;
      await landWith([], null);
      expect(progress.isLabelBeforeJumpArmed()).toBe(false);
    });

    it('does nothing once the labeler has moved on', async () => {
      await landWith([], async () => {
        viewer.getPanoId = () => 'pano-elsewhere';
        return null;
      });
      expect(progress.isLabelBeforeJumpArmed()).toBe(false);
    });
  });

  describe('landing at the end of a street seen too little of to finish (#6096)', () => {
    let deadEnd;

    /** Lands at the street's end with a link pointing on, and `landing` as the walk's next stop. */
    const landAtUnseenEnd = async (landing, { advancesWalk = () => false, links, arrive = listeners.landed } = {}) => {
      current = makeTask(1, { atEnd: true, coveredEnough: false, connected: false });
      current.advancesWalk = advancesWalk;
      viewer.getPanoId = () => 'pano-here';
      viewer.getLinkedPanos = () => links ?? [{ panoId: 'pano-past-the-end', heading: 45 }];
      sweep.findLanding = typeof landing === 'function' ? landing : async () => landing;
      arrive();
      await checksAnswered();
    };

    beforeEach(() => {
      deadEnd = vi.fn();
      progress.onDeadEndChanged(deadEnd);
    });

    it('is a dead end when no pano lies further down the street, whatever links lead on', async () => {
      await landAtUnseenEnd(null);

      expect(progress.isAtDeadEnd()).toBe(true);
      expect(deadEnd).toHaveBeenCalledExactlyOnceWith(true);
      // The street can't end: giving it up is left to the labeler's step forward.
      expect(progress.isLabelBeforeJumpArmed()).toBe(false);
      expect(taskContainer.endTask).not.toHaveBeenCalled();
    });

    it('is not one while a pano is still ahead', async () => {
      await landAtUnseenEnd({ panoId: 'pano-ahead' });
      expect(progress.isAtDeadEnd()).toBe(false);
      expect(deadEnd).not.toHaveBeenCalled();
    });

    it('is not one while the link a step would take gets further down the street: the search can miss a pano',
      async () => {
        const reached = vi.fn(() => true);
        await landAtUnseenEnd(null, { advancesWalk: reached });

        expect(progress.isAtDeadEnd()).toBe(false);
        expect(reached).toHaveBeenCalledWith(expect.objectContaining({ panoId: 'pano-past-the-end' }));
      });

    it('is not one while the link a step would take could not be placed: it may lead on', async () => {
      viewer.getLinkedPanoPositions = async () => [];
      await landAtUnseenEnd(null);
      expect(progress.isAtDeadEnd()).toBe(false);
    });

    it('is one when only a link off the route\'s way gets further: no step forward would take it', async () => {
      await landAtUnseenEnd(null, { advancesWalk: () => true, links: [{ panoId: 'pano-aside', heading: 135 }] });
      expect(progress.isAtDeadEnd()).toBe(true);
    });

    it('is found on the pano the page opened on too, which no landing led to', async () => {
      await landAtUnseenEnd(null, { arrive: () => progress.checkStartingPano() });
      expect(progress.isAtDeadEnd()).toBe(true);
    });

    it('bars walking until the pano is settled and its links are checked', async () => {
      let answer;
      const landing = new Promise((resolve) => { answer = resolve; });
      const arrived = landAtUnseenEnd(() => landing);
      const answered = vi.fn();
      checksAnswered().then(answered);
      await new Promise((resolve) => setTimeout(resolve));
      expect(nav.holdWalkUntil).toHaveBeenCalledOnce();
      expect(answered).not.toHaveBeenCalled();

      answer(null);
      await arrived;
      expect(answered).toHaveBeenCalled();
      expect(progress.isAtDeadEnd()).toBe(true);
    });

    it('is not one on a lookup that can miss panos (infra3d)', async () => {
      viewer.findPanoNearCanMiss = () => true;
      await landAtUnseenEnd(null);
      expect(progress.isAtDeadEnd()).toBe(false);
    });

    it('is not one when the lookup went unanswered', async () => {
      await landAtUnseenEnd(async () => { throw new Error('provider down'); });
      expect(progress.isAtDeadEnd()).toBe(false);
    });

    it('is not one once the labeler has moved on, or is mid-move', async () => {
      await landAtUnseenEnd(async () => {
        viewer.getPanoId = () => 'pano-elsewhere';
        return null;
      });
      expect(progress.isAtDeadEnd()).toBe(false);

      await landAtUnseenEnd(async () => {
        nav.moving = true;
        return null;
      });
      expect(progress.isAtDeadEnd()).toBe(false);
    });

    it('is left behind by the next landing', async () => {
      await landAtUnseenEnd(null);
      await landAtUnseenEnd({ panoId: 'pano-ahead' });

      expect(progress.isAtDeadEnd()).toBe(false);
      expect(deadEnd.mock.calls).toEqual([[true], [false]]);
    });

    it('is left behind when the street changes with no landing, as when the move off a given-up street finds nothing',
      async () => {
        await landAtUnseenEnd(null);
        listeners.streetChanged();

        expect(progress.isAtDeadEnd()).toBe(false);
        expect(deadEnd.mock.calls).toEqual([[true], [false]]);
      });

    it('logs a failure after the lookups, which nothing else would report', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      progress.onDeadEndChanged(() => { throw new Error('arrows gone'); });
      await landAtUnseenEnd(null);
      expect(console.error).toHaveBeenCalledWith('Could not check which steps this pano offers:', expect.any(Error));
    });

    it('is left behind at once, before the new pano\'s lookup answers', async () => {
      await landAtUnseenEnd(null);
      let whileLookingUp;
      await landAtUnseenEnd(async () => {
        whileLookingUp = progress.isAtDeadEnd();
        return null;
      });

      expect(whileLookingUp).toBe(false);
      expect(progress.isAtDeadEnd()).toBe(true);
    });
  });

  describe('landing where the link ahead hops far down the street (#6096)', () => {
    const FAR = { panoId: 'pano-far', heading: 45 };
    let skipped;

    /**
     * Lands 40 m down the street with a link ahead to a pano at 180 m, and `landing` as the walk's next stop. The
     * fakes' positions carry `alongM`, which is all the fake street measures by.
     */
    const landBeforeFarLink = async (landing, { leavesGap = true, positions, arrive = listeners.landed } = {}) => {
      current = makeTask(1, { coveredEnough: false });
      current.hopLeavesGap = vi.fn((_from, to) => (typeof leavesGap === 'function' ? leavesGap(to) : leavesGap));
      current.getDistanceFromStart = ({ alongM }) => alongM;
      viewer.getPanoId = () => 'pano-here';
      viewer.getPosition = () => ({ ...at(40), alongM: 40 });
      viewer.getLinkedPanos = () => [FAR, { panoId: 'pano-behind', heading: 225 }];
      viewer.getLinkedPanoPositions = positions ?? (async () => [{ ...FAR, ...at(180), alongM: 180 }]);
      sweep.findLanding = vi.fn(typeof landing === 'function' ? landing : async () => landing);
      arrive();
      await checksAnswered();
    };

    beforeEach(() => {
      skipped = vi.fn();
      progress.onSkippedLinksChanged(skipped);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    it('skips the link when the walk can land on a nearer pano', async () => {
      await landBeforeFarLink({ panoId: 'pano-next', alongM: 50 });

      expect(progress.skippedLinks()).toEqual(['pano-far']);
      expect(skipped).toHaveBeenCalledExactlyOnceWith(['pano-far']);
      expect(tracker.push).toHaveBeenCalledWith('FarLinkSkipped',
        { linkPanoId: 'pano-far', hopM: 140, landingPanoId: 'pano-next' });
    });

    it('skips every link that hops past the pano the walk can land on, and logs each', async () => {
      const further = { panoId: 'pano-further', heading: 50 };
      const side = { panoId: 'pano-side', heading: 135 };
      current = makeTask(1, { coveredEnough: false });
      const positions = async () => [
        { ...FAR, ...at(180), alongM: 180 },
        { ...further, ...at(220), alongM: 220 },
        { ...side, ...at(45), alongM: 45 },
      ];
      const leavesGap = ({ alongM }) => alongM > 90;
      await landBeforeFarLink({ panoId: 'pano-next', alongM: 50 }, { positions, leavesGap });

      expect(progress.skippedLinks()).toEqual(['pano-far', 'pano-further']);
      expect(tracker.push).toHaveBeenCalledWith('FarLinkSkipped',
        { linkPanoId: 'pano-far', hopM: 140, landingPanoId: 'pano-next' });
      expect(tracker.push).toHaveBeenCalledWith('FarLinkSkipped',
        { linkPanoId: 'pano-further', hopM: 180, landingPanoId: 'pano-next' });
    });

    it('keeps a link that hops no further than a walked stretch may span, without searching', async () => {
      await landBeforeFarLink({ panoId: 'pano-next', alongM: 50 }, { leavesGap: false });

      expect(progress.skippedLinks()).toEqual([]);
      expect(sweep.findLanding).not.toHaveBeenCalled();
    });

    it.each([
      ['nothing ahead', null],
      ['only the pano the link leads to', { panoId: 'pano-far', alongM: 180 }],
      ['only a pano further on than the link', { panoId: 'pano-beyond', alongM: 200 }],
    ])('keeps the link when the walk finds %s: it is the way on', async (_found, landing) => {
      await landBeforeFarLink(landing);
      expect(progress.skippedLinks()).toEqual([]);
      expect(skipped).not.toHaveBeenCalled();
    });

    it('keeps a link nobody could place, and one whose search went unanswered', async () => {
      await landBeforeFarLink({ panoId: 'pano-next', alongM: 50 }, { positions: async () => [] });
      expect(progress.skippedLinks()).toEqual([]);

      await landBeforeFarLink(async () => { throw new Error('provider down'); });
      expect(progress.skippedLinks()).toEqual([]);
      expect(console.warn).toHaveBeenCalledWith('Could not check the links ahead for a skipped stretch:',
        expect.any(Error));
    });

    it('skips nothing once the labeler has moved on, or is mid-move', async () => {
      await landBeforeFarLink(async () => {
        viewer.getPanoId = () => 'pano-elsewhere';
        return { panoId: 'pano-next', alongM: 50 };
      });
      expect(progress.skippedLinks()).toEqual([]);

      await landBeforeFarLink(async () => {
        nav.moving = true;
        return { panoId: 'pano-next', alongM: 50 };
      });
      expect(progress.skippedLinks()).toEqual([]);
      expect(tracker.push).not.toHaveBeenCalledWith('FarLinkSkipped', expect.anything());
    });

    it('checks the pano the page opened on, which no landing does', async () => {
      await landBeforeFarLink({ panoId: 'pano-next', alongM: 50 }, { arrive: () => progress.checkStartingPano() });
      expect(progress.skippedLinks()).toEqual(['pano-far']);
    });

    it.each([
      ['the tutorial', 'isOnboarding'],
      ['free exploration', 'isExploreAddressMode'],
    ])('leaves the pano the page opened on alone in %s', async (_mode, flag) => {
      config[flag] = true;
      await landBeforeFarLink({ panoId: 'pano-next', alongM: 50 }, { arrive: () => progress.checkStartingPano() });

      expect(sweep.findLanding).not.toHaveBeenCalled();
      expect(progress.skippedLinks()).toEqual([]);
    });

    it('forgets the skipped link when the street changes with no landing', async () => {
      await landBeforeFarLink({ panoId: 'pano-next', alongM: 50 });
      listeners.streetChanged();

      expect(progress.skippedLinks()).toEqual([]);
      expect(skipped).toHaveBeenLastCalledWith([]);
    });

    it('forgets the skipped link on the next landing', async () => {
      await landBeforeFarLink({ panoId: 'pano-next', alongM: 50 });
      viewer.getLinkedPanoPositions = async () => [];
      listeners.landed();
      await checksAnswered();

      expect(progress.skippedLinks()).toEqual([]);
      expect(skipped).toHaveBeenLastCalledWith([]);
    });
  });

  describe('jumping to the street the prompt was for', () => {
    it('finishes the street under the mission it was walked in, lowers the prompt, and faces forward', async () => {
      const armed = vi.fn();
      progress.onLabelBeforeJumpChanged(armed);
      landAtEndBeforeJump();
      const ended = current;
      const missionAtPrompt = mission;
      mission = { pushATaskToTheRoute: vi.fn() }; // The mission moved on while the prompt was up.

      await progress.jumpToANewTask();

      expect(taskContainer.endTask).toHaveBeenCalledWith(ended);
      expect(missionAtPrompt.pushATaskToTheRoute).toHaveBeenCalledWith(ended);
      expect(mission.pushATaskToTheRoute).not.toHaveBeenCalled();
      expect(armed).toHaveBeenLastCalledWith(false);
      expect(progress.isLabelBeforeJumpArmed()).toBe(false);
      expect(taskContainer.setCurrentTask).toHaveBeenCalledWith(next);
      expect(taskContainer.nextAfterJump).toBeNull();
      expect(panoManager.turnTo).toHaveBeenCalledWith(45);
      expect(jumpAlert.onClickJumpMessage).toHaveBeenCalled();
    });

    it('asks for the next street when none was armed, and leaves a given-up street unfinished', async () => {
      current = makeTask(1, { givenUp: true });
      const givenUp = current;
      next = makeTask(2);

      await progress.jumpToANewTask();

      expect(taskContainer.endTask).not.toHaveBeenCalled();
      expect(taskContainer.nextTask).toHaveBeenCalledWith(givenUp);
      expect(taskContainer.setCurrentTask).toHaveBeenCalledWith(next);
    });

    it('turns nowhere when the move did not land', async () => {
      landed = false;

      await progress.jumpToANewTask();

      expect(panoManager.turnTo).not.toHaveBeenCalled();
      expect(jumpAlert.onClickJumpMessage).not.toHaveBeenCalled();
    });

    it('has nowhere to jump in free exploration', async () => {
      config.isExploreAddressMode = true;

      await progress.jumpToANewTask();

      expect(nav.moveToNextStreet).not.toHaveBeenCalled();
    });
  });

  describe('after a landing', () => {
    it('credits the pano to whichever street it is on in free exploration, with no end of street', () => {
      config.isExploreAddressMode = true;
      current = makeTask(1, { atEnd: true });

      listeners.landed();

      expect(taskContainer.recordExploreMove).toHaveBeenCalledWith(at(100));
      expect(current.recordVisit).not.toHaveBeenCalled();
      expect(taskContainer.endTask).not.toHaveBeenCalled();
      expect(missionModel.updateMissionProgress).toHaveBeenCalledWith(mission, { id: 7 });
    });

    it('copes with no current street yet', () => {
      current = null;

      expect(() => listeners.landed()).not.toThrow();
      expect(taskContainer.updateCurrentTask).toHaveBeenCalled();
      expect(sweep.preloadAhead).not.toHaveBeenCalled();
    });

    it('skips the preload while something holds walking, or before the streets have loaded', () => {
      nav.walking.isHeld = () => true;
      listeners.landed();
      expect(sweep.preloadAhead).not.toHaveBeenCalled();

      nav.walking.isHeld = () => false;
      taskContainer.tasksLoaded = () => false;
      listeners.landed();
      expect(sweep.preloadAhead).not.toHaveBeenCalled();
    });

    it('lets a failed preload go with a warning', () => {
      sweep.preloadAhead.mockImplementation(() => { throw new Error('no viewer'); });
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      expect(() => listeners.landed()).not.toThrow();

      expect(console.warn).toHaveBeenCalledWith('Failed to preload the next move target:', expect.any(Error));
    });
  });

  it('ends the region where the labeler stands when the streets run out of imagery', () => {
    const exhausted = vi.fn();
    const routeEnd = vi.fn();
    progress.onRegionExhausted(exhausted);
    progress.onRouteEndReached(routeEnd);

    listeners.ranOut();
    expect(regionModel.setComplete).toHaveBeenCalled();
    expect(exhausted).toHaveBeenCalled();
    expect(routeEnd).not.toHaveBeenCalled();

    regionModel.isRoute = true;
    listeners.ranOut();
    expect(routeEnd).toHaveBeenCalled();
  });
});
