/** @typedef {import('./Region.js').Region} Region */
/** @typedef {import('../data/Tracker.js').Tracker} Tracker */

// TODO generalize this whole thing so that it functions as either a region OR a route.
/**
 * Tracks what the user is exploring (a region, or a custom route) and whether they've finished it.
 */
export class RegionModel {
  #userRouteId;
  #tracker;
  #currentRegion = null;
  #regionCompleteAcrossAllUsers = false;
  /** The street whose finish completed the region this visit; held until the mission-complete screen claims it. */
  #pendingCelebrationStreetEdgeId = null;

  /**
   * @param {?number} userRouteId - The route walk the user is on; null on a region audit.
   * @param {Tracker} tracker
   */
  constructor(userRouteId, tracker) {
    this.#userRouteId = userRouteId ?? null;
    this.#tracker = tracker;
    this.isRoute = this.#userRouteId !== null;
    this.isRouteComplete = this.isRoute ? false : null;
    this.isRegionComplete = this.isRoute ? null : false;
  }

  /**
   * @returns {?Region} The region being explored, or null before one is set.
   */
  currentRegion() {
    return this.#currentRegion;
  }

  setCurrentRegion(region) {
    this.#currentRegion = region;
  }

  /**
   * @returns {boolean} Whether every street in the region has been audited by someone, not just this user.
   */
  getRegionCompleteAcrossAllUsers() {
    return this.#regionCompleteAcrossAllUsers;
  }

  setRegionCompleteAcrossAllUsers() {
    this.#regionCompleteAcrossAllUsers = true;
  }

  /**
   * Records that this user just finished the region's last unexplored street. Nothing is shown here: interrupting a
   * mission mid-street read as "you are done" when the user had distance left (#6039), so the celebration waits for
   * the mission-complete screen, which claims it with claimNeighborhoodCelebration().
   * @param {number} streetEdgeId - The street whose finish completed the region.
   */
  completeRegionAcrossAllUsers(streetEdgeId) {
    if (!this.#currentRegion) return;
    this.#regionCompleteAcrossAllUsers = true;
    this.#pendingCelebrationStreetEdgeId = streetEdgeId;
    this.#tracker.push('NeighborhoodComplete_AcrossAllUsers', { RegionId: this.#currentRegion.getRegionId() });
  }

  /**
   * Hands over the pending neighborhood celebration, once, and logs that it is being shown.
   * @returns {?{streetEdgeId: number}} The street that completed the region, or null when nothing is pending.
   * @example
   * const celebration = regionModel.claimNeighborhoodCelebration();
   * if (celebration) highlightStreet(celebration.streetEdgeId);
   */
  claimNeighborhoodCelebration() {
    const streetEdgeId = this.#pendingCelebrationStreetEdgeId;
    if (streetEdgeId === null) return null;
    this.#pendingCelebrationStreetEdgeId = null;
    this.#tracker.push('NeighborhoodCompleteCelebration_Shown', {
      RegionId: this.#currentRegion.getRegionId(), StreetEdgeId: streetEdgeId,
    });
    return { streetEdgeId };
  }

  /** Marks the current route or region as finished by this user, and logs it. */
  setComplete() {
    if (this.isRoute) {
      this.#tracker.push('RouteComplete', { UserRouteId: this.#userRouteId });
      this.isRouteComplete = true;
    } else {
      if (!this.#currentRegion) return;
      this.#tracker.push('NeighborhoodComplete_ByUser', { RegionId: this.#currentRegion.getRegionId() });
      this.isRegionComplete = true;
    }
  }

  isRouteOrRegionComplete() {
    return this.isRouteComplete || this.isRegionComplete;
  }
}
