/**
 * The "mission complete" modal: a centered card shown over the dimmed Explore tool after a mission finishes. It shows
 *  a map of the streets worked on and labels placed during the mission, a label-type and street-tier legend, the
 *  region's progress, and distance/label totals for the region.
 *
 * When the mission included the street that finished the neighborhood for everyone (#6039), the same card celebrates
 *  that instead: a seal takes the badge's place, the map frames the whole neighborhood with that street called out,
 *  and confetti falls.
 */

import * as turf from '@turf/turf';
import i18next from 'i18next';
import { BadgeAchievements } from '../../common/BadgeAchievements.js';
import { Confetti } from '../../common/Confetti.js';
import { ProgressBar } from '../../common/ProgressBar.js';
import { util } from '../../common/utilities.js';
import { RegionProgressBar } from '../sidebar/RegionProgressBar.js';
import '../../common/utilitiesMath.js';
import '../../common/utilitiesSidewalk.js';
/** @typedef {import('../game/AudioEffect.js').AudioEffect} AudioEffect */
/** @typedef {import('../label/LabelContainer.js').LabelContainer} LabelContainer */
/** @typedef {import('../navigation/MinimapMissionProgress.js').MinimapMissionProgress} MinimapMissionProgress */
/** @typedef {import('../mission/Mission.js').Mission} Mission */
/** @typedef {import('../mission/MissionContainer.js').MissionContainer} MissionContainer */
/** @typedef {import('../mission/MissionModel.js').MissionModel} MissionModel */
/** @typedef {import('../sidebar/MissionPanel.js').MissionPanel} MissionPanel */
/** @typedef {import('./ModalMissionCompleteMap.js').ModalMissionCompleteMap} ModalMissionCompleteMap */
/** @typedef {import('../sidebar/OverallStats.js').OverallStats} OverallStats */
/** @typedef {import('../../common/Gate.js').Gate} Gate */
/** @typedef {import('../panorama/PanoManager.js').PanoManager} PanoManager */
/** @typedef {import('../region/Region.js').Region} Region */
/** @typedef {import('../region/RegionModel.js').RegionModel} RegionModel */
/** @typedef {import('../task/TaskContainer.js').TaskContainer} TaskContainer */

export class ModalMissionComplete {
  #missionContainer;
  #taskContainer;
  #regionModel;
  #labelContainer;
  #overallStats;
  #missionPanel;
  #missionProgressBar;
  #minimapMissionProgress;
  #audioEffect;
  #panoManager;
  #interactionLock;
  #map;
  #progressBar;
  #els;

  #isOpen = false;
  #primaryAction = null;
  #showingScreen = false;
  #canContinue = false;
  #legendBuilt = false;
  /** Whether the mission on screen finished the neighborhood's last unexplored street. */
  #celebrating = false;

  /**
   * @param {MissionContainer} missionContainer - The mission container.
   * @param {MissionModel} missionModel - The mission model (emits mission lifecycle events).
   * @param {TaskContainer} taskContainer - The task container.
   * @param {RegionModel} regionModel - Says whether a route or region is finished, which changes the title.
   * @param {LabelContainer} labelContainer - Whose labels the map and the stats show.
   * @param {OverallStats} overallStats - The user's mission count, for the badge.
   * @param {MissionPanel} missionPanel - Re-headed for the next mission.
   * @param {ProgressBar} missionProgressBar - Reset for the next mission.
   * @param {MinimapMissionProgress} minimapMissionProgress - Reset for the next mission.
   * @param {AudioEffect} audioEffect - The success chime.
   * @param {PanoManager} panoManager - Where a finished route hands free exploration off.
   * @param {Gate} interactionLock - Held while the screen is up, so nothing behind it responds.
   * @param {ModalMissionCompleteMap} modalMissionCompleteMap - The map component for the modal.
   */
  constructor(missionContainer, missionModel, taskContainer, regionModel, labelContainer, overallStats, missionPanel,
    missionProgressBar, minimapMissionProgress, audioEffect, panoManager, interactionLock,
    modalMissionCompleteMap) {
    this.#missionContainer = missionContainer;
    this.#taskContainer = taskContainer;
    this.#regionModel = regionModel;
    this.#labelContainer = labelContainer;
    this.#overallStats = overallStats;
    this.#missionPanel = missionPanel;
    this.#missionProgressBar = missionProgressBar;
    this.#minimapMissionProgress = minimapMissionProgress;
    this.#audioEffect = audioEffect;
    this.#panoManager = panoManager;
    this.#interactionLock = interactionLock;
    this.#map = modalMissionCompleteMap;

    this.#els = {
      holder: document.getElementById('modal-mission-complete-holder'),
      foreground: document.getElementById('modal-mission-complete-foreground'),
      background: document.getElementById('modal-mission-complete-background'),
      title: document.getElementById('modal-mission-complete-title'),
      subtitle: document.getElementById('modal-mission-complete-subtitle'),
      badge: document.getElementById('modal-mission-complete-badge'),
      seal: document.getElementById('modal-mission-complete-seal'),
      sealText: document.getElementById('modal-mission-complete-seal-text'),
      finishingLegendItem: document.getElementById('modal-mission-complete-legend-finishing'),
      labelLegend: document.getElementById('modal-mission-complete-label-legend'),
      communityLegendItem: document.getElementById('modal-mission-complete-legend-community'),
      distanceAll: document.getElementById('modal-mission-complete-distance-all'),
      distanceYou: document.getElementById('modal-mission-complete-distance-you'),
      labelsAll: document.getElementById('modal-mission-complete-labels-all'),
      labelsYou: document.getElementById('modal-mission-complete-labels-you'),
      primaryButton: document.getElementById('modal-mission-complete-close-button-primary'),
      secondaryButton: document.getElementById('modal-mission-complete-close-button-secondary'),
    };

    this.#progressBar = new RegionProgressBar({
      fill: 'modal-region-progress-fill',
      you: 'modal-region-progress-you',
      community: 'modal-region-progress-community',
      rate: 'modal-region-progress-rate',
    }, regionModel, taskContainer);

    // The primary button starts the next explore mission (or loads a new area); secondary opens validation.
    this.#els.primaryButton.addEventListener('click', () => this.#closeModal('primary'));
    this.#els.secondaryButton.addEventListener('click', () => this.#closeModal('secondary'));

    // The next explore mission can't start until it has loaded, so gate the primary button on that.
    missionModel.on('MissionProgress:complete', () => {
      this.#canContinue = false;
    });
    missionContainer.on('MissionContainer:missionLoaded', () => {
      this.#canContinue = true;
      if (this.#showingScreen) this.#updateButtonsEnabled();
    });

    this.hide();
  }

  isOpen() {
    return this.#isOpen;
  }

  /**
   * Populates the modal for the just-completed mission: title, badge, map, legend, progress bar, and stats.
   * @param {Mission} mission - The completed mission.
   * @param {Region} region - The region the mission was in.
   */
  update(mission, region) {
    const unit = { units: util.turfDistanceUnits() };
    const isRoute = this.#regionModel.isRoute;

    // Claimed here, once: a later mission in the same neighborhood gets the ordinary screen.
    const celebration = this.#regionModel.claimNeighborhoodCelebration();
    this.#celebrating = celebration !== null;
    const finishingStreet = celebration
      ? this.#taskContainer.getTasks().find((task) => task.getStreetEdgeId() === celebration.streetEdgeId)
      : undefined;

    this.#buildLabelLegend();
    this.#updateTitle(mission, region);
    this.#updateBadge();
    this.#updateSeal(Boolean(finishingStreet));

    // Render the map asynchronously. We deliberately don't await it: the modal appears right away, and the streets
    // and labels paint in once the map and its label layers are ready.
    const missionId = mission.getProperty('missionId');
    mission.pushATaskToTheRoute(this.#taskContainer.getCurrentTask());
    this.#map.update(this.#buildStreetTiers(mission, missionId), this.#buildLabelData(missionId),
      finishingStreet ? { finishingStreet: finishingStreet.getGeoJSON() } : {})
      .catch((e) => console.error('Failed to render the mission-complete map.', e));

    // The region progress bar reads live task data, the same as the sidebar's copy.
    this.#progressBar.update();

    // The community totals don't apply on a user-defined route, so hide them there.
    this.#els.distanceAll.style.display = isRoute ? 'none' : '';
    this.#els.labelsAll.style.display = isRoute ? 'none' : '';
    this.#els.communityLegendItem.style.display = isRoute ? 'none' : '';

    // Distance and the user's own label count come from data already on the client (the user's labels for this
    // region are loaded at page load; see /label/resumeMission), so they're filled in synchronously.
    this.#els.distanceAll.textContent = i18next.t('mission-complete.stat-distance-all', {
      distance: this.#formatDistance(this.#taskContainer.getAllUsersCompletedTaskDistance()),
    });
    this.#els.distanceYou.textContent = i18next.t('mission-complete.stat-distance-you', {
      distance: this.#formatDistance(this.#taskContainer.getCompletedTaskDistance(unit)),
    });
    this.#els.labelsYou.textContent = i18next.t('mission-complete.stat-labels-you', {
      count: this.#formatNumber(this.#labelContainer.countLabels()),
    });

    // The region-wide label total is the only stat that needs the server, so fetch it (skipped on routes).
    if (!isRoute) this.#fetchRegionLabelCount(region.getRegionId());
  }

  /** Sets the title and subtitle, accounting for finishing a route or a whole region. */
  #updateTitle(mission, region) {
    const regionName = region.getProperty('name');
    if (this.#regionModel.isRouteComplete) {
      this.#els.title.textContent = i18next.t('mission-complete.title-route-complete');
    } else if (this.#regionModel.isRegionComplete) {
      // Also true when this user walked every street themselves, and the stronger claim of the two.
      this.#els.title.textContent = i18next.t('mission-complete.title-region-complete', { regionName });
    } else if (this.#celebrating) {
      this.#els.title.textContent = i18next.t('mission-complete.title-neighborhood-explored', { regionName });
    } else {
      this.#els.title.textContent = i18next.t('mission-complete.title-generic');
    }
    if (this.#celebrating) {
      this.#els.subtitle.textContent = i18next.t('mission-complete.subtitle-neighborhood-explored');
      return;
    }
    this.#els.subtitle.textContent = i18next.t('mission-complete.subtitle', {
      distance: this.#formatMissionDistance(mission.getDistance('miles')),
      regionName,
    });
  }

  /**
   * Swaps the missions badge for the neighborhood seal while celebrating, and back for an ordinary mission.
   * @param {boolean} hasFinishingStreet - Whether the map will call out the finishing street, which the legend names.
   */
  #updateSeal(hasFinishingStreet) {
    this.#els.badge.hidden = this.#celebrating;
    this.#els.seal.hidden = !this.#celebrating;
    this.#els.finishingLegendItem.hidden = !hasFinishingStreet;
    this.#els.foreground.classList.toggle('mission-complete--finishing-street', hasFinishingStreet);
    if (!this.#celebrating) return;
    this.#els.sealText.textContent = `${ProgressBar.formatPercent(1)}%`;
    this.#els.seal.setAttribute('role', 'img');
    this.#els.seal.setAttribute('aria-label', i18next.t('mission-complete.seal-label'));
  }

  /** Shows the mission badge for the user's total completed-mission count, matching the dashboard. */
  #updateBadge() {
    const missionsThisSession = this.#missionContainer.getMissionsCompletedThisSession();
    const liveCount = this.#overallStats.getLiveMissionCount(missionsThisSession);
    const missionCount = liveCount === null ? missionsThisSession : liveCount;
    const earnedLevel = BadgeAchievements.getLevelForValue('missions', missionCount);

    // Show the highest earned badge; before the first is earned (or the first badge if none earned yet).
    const displayLevel = Math.max(1, earnedLevel);
    this.#els.badge.src = util.assetPath(`images/badges/badge_missions_badge${displayLevel}.svg`);
    this.#els.badge.alt = i18next.t('mission-complete.badge-alt');
  }

  /**
   * Fetches the region's total label count (across all users) and fills it in once it resolves.
   * @param {number} regionId - The current region's id.
   */
  #fetchRegionLabelCount(regionId) {
    fetch(`/label/countInRegion?regionId=${regionId}`, { headers: { Accept: 'application/json' } })
      .then((response) => response.json())
      .then((result) => {
        this.#els.labelsAll.textContent = i18next.t('mission-complete.stat-labels-all', {
          count: this.#formatNumber(result.label_count),
        });
      })
      .catch((e) => console.error('Failed to load the region label count.', e));
  }

  /** Builds the static label-type legend once, matching the label map's colors and names. */
  #buildLabelLegend() {
    if (this.#legendBuilt) return;
    const colors = util.misc.getLabelColors();
    for (const labelType of util.misc.VALID_LABEL_TYPES) {
      const item = document.createElement('li');
      item.className = 'mission-complete__legend-item';

      const dot = document.createElement('span');
      dot.className = 'mission-complete__legend-dot';
      dot.style.backgroundColor = colors[labelType].fillStyle;
      dot.style.borderColor = colors[labelType].strokeStyle;

      const name = document.createElement('span');
      name.textContent = util.misc.labelTypeName(labelType);

      item.appendChild(dot);
      item.appendChild(name);
      this.#els.labelLegend.appendChild(item);
    }
    this.#legendBuilt = true;
  }

  /**
   * Builds the three street-tier FeatureCollections from the task data: the streets covered in the just-finished
   * mission, the streets the user covered in earlier missions, and the streets completed by the wider community.
   * @param {Mission} mission - The completed mission.
   * @param {number} missionId - The completed mission's id.
   * @returns {object} { thisMission, previous, community } GeoJSON FeatureCollections.
   */
  #buildStreetTiers(mission, missionId) {
    const missionTasks = mission.getRoute();
    const missionStreetIds = missionTasks.map((task) => task.getStreetEdgeId());

    // This-mission tier: the portion of each mission street that was covered during this mission.
    const thisMissionFeatures = missionTasks.map((task) => {
      const missionStart = task.getMissionStart(missionId);
      let coordinates;
      if (missionStart || !task.isComplete()) {
        const start = missionStart ? missionStart : task.getStartCoordinate();
        let end;
        if (task.isComplete()) {
          end = task.getEndCoordinate();
        } else {
          // A street reached via a jump the user never moved along has its furthest point at its start, so the
          // slice is a zero-length line, or, should turf collapse it to a point, one #isDrawableLine drops. (#4204)
          const furthest = task.getFurthestPointReached();
          end = { lat: furthest.geometry.coordinates[1], lng: furthest.geometry.coordinates[0] };
        }
        coordinates = task.getSubsetOfCoordinates(start, end);
      } else {
        coordinates = task.getGeoJSON().geometry.coordinates;
      }
      return /** @type {GeoJSON.Feature<GeoJSON.LineString>} */ ({
        type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates },
      });
    });

    // Previous-missions tier: streets the user finished outside this mission, plus the earlier-completed portion of
    // any mission street the user had partly covered before.
    const userCompletedTasks = [...this.#taskContainer.getWalkedTasks()];
    const partialCurrentTask = missionTasks.find((task) => !task.isComplete() && task.getMissionStart(missionId));
    if (partialCurrentTask) userCompletedTasks.push(partialCurrentTask);

    /** @type {GeoJSON.Feature<GeoJSON.LineString>[]} */
    const previousFeatures = [];
    for (const task of userCompletedTasks) {
      const missionIndex = missionStreetIds.indexOf(task.getStreetEdgeId());
      if (missionIndex === -1) {
        previousFeatures.push(task.getGeoJSON());
        continue;
      }
      const missionStreet = missionTasks[missionIndex];
      const missionStart = missionStreet.getMissionStart(missionId);
      const streetStart = missionStreet.getStartCoordinate();
      if (missionStart && streetStart) {
        const distFromStart = turf.distance(turf.point([streetStart.lng, streetStart.lat]),
          turf.point([missionStart.lng, missionStart.lat]));
        // Only draw the earlier portion if it's more than a few meters (otherwise it's just the mission start).
        if (distFromStart > 0.003) {
          const coordinates = missionStreet.getSubsetOfCoordinates(streetStart, missionStart);
          previousFeatures.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } });
        }
      }
    }

    // Community tier: on a route, the streets still left to do; otherwise, all streets completed by any user. A street
    // given up on for missing imagery is drawn as walked above, so leaving it in here would draw it twice — done and
    // outstanding — on the map celebrating a route the labeler just finished.
    const communityTasks = this.#regionModel.isRoute
      ? this.#taskContainer.getUnwalkedTasks()
      : this.#taskContainer.getCompletedTasksAllUsersUsingPriority();

    return {
      thisMission: { type: 'FeatureCollection', features: thisMissionFeatures.filter(this.#isDrawableLine) },
      previous: { type: 'FeatureCollection', features: previousFeatures.filter(this.#isDrawableLine) },
      community: {
        type: 'FeatureCollection',
        features: communityTasks.map((task) => task.getGeoJSON()).filter(this.#isDrawableLine),
      },
    };
  }

  /**
   * Reports whether a LineString feature has enough real coordinates to hand to Mapbox. A mission can cover ~zero
   * usable length of a street (it ended at a street boundary, the street was reached via a jump, etc.), in which case
   * turf.lineSlice/cleanCoords collapses the segment to a single point or nothing. Mapbox then throws deep in its
   * tiler ("Cannot read properties of null (reading 'x')") and the failure bubbles up into a page reload; filtering
   * those degenerate features out here keeps them out of the source entirely. (#4204)
   * @param {?GeoJSON.Feature<GeoJSON.LineString>} feature - A GeoJSON Feature, or null/undefined.
   * @returns {boolean} True if the feature is a LineString with at least two finite [lng, lat] coordinates.
   */
  #isDrawableLine(feature) {
    const coords = feature?.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) return false;
    return coords.every((c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]));
  }

  /**
   * Builds a GeoJSON FeatureCollection of the labels the user placed during the given mission.
   * @param {number} missionId - The completed mission's id.
   * @returns {object} GeoJSON FeatureCollection of label points.
   */
  #buildLabelData(missionId) {
    const features = this.#labelContainer.getAllLabels()
      .filter((label) => !label.isDeleted() && label.getProperty('missionId') === missionId)
      .map((label) => {
        const latLng = label.toLatLng();
        return {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [latLng.lng, latLng.lat] },
          // `has_validations: false` marks the labels as unvalidated so addLabelsToMap's default filter shows them.
          properties: {
            label_id: label.getProperty('temporaryLabelId'),
            label_type: label.getLabelType(),
            correct: null,
            has_validations: false,
          },
        };
      });
    return { type: 'FeatureCollection', features };
  }

  /** Shows the modal and decides which actions the buttons take; the tool is stopped under it. */
  show() {
    this.#isOpen = true;

    this.#audioEffect.load('success');
    this.#audioEffect.play('success');

    this.#interactionLock.hold('mission-complete');

    this.#els.holder.style.visibility = 'visible';
    this.#els.foreground.style.visibility = 'visible';
    this.#els.background.style.visibility = 'visible';

    // The map was created while the modal was hidden, so make sure it fills its now-visible container.
    this.#map.resize();

    // The secondary button always opens validation. The primary button starts the next explore mission, or loads a
    // fresh area once the user has finished the whole route/region.
    this.#els.secondaryButton.textContent = i18next.t('mission-complete.button-try-validation');
    if (this.#regionModel.isRouteComplete) {
      // After finishing a route, drop the user into free exploration right where they ended (#4451/#4579) rather
      // than jumping to a fresh region mission elsewhere.
      this.#els.primaryButton.textContent = i18next.t('mission-complete.button-keep-exploring-here');
      this.#primaryAction = 'exploreHere';
      this.#canContinue = true;
    } else if (this.#regionModel.isRouteOrRegionComplete()) {
      this.#els.primaryButton.textContent = i18next.t('mission-complete.button-next-mission');
      this.#primaryAction = 'reloadExplore';
      this.#canContinue = true;
    } else {
      this.#els.primaryButton.textContent = i18next.t('mission-complete.button-next-mission');
      this.#primaryAction = 'explore';
    }

    this.#showingScreen = true;
    this.#updateButtonsEnabled();

    this.#checkMissionBadgeUnlock();

    // Above the card (the holder's z-index is 1000), and a no-op for anyone who asked for reduced motion.
    if (this.#celebrating) Confetti.burst({ zIndex: 1001 });
  }

  /**
   * Shows a badge-unlock toast over the modal if completing this mission crossed into a new mission-badge level.
   */
  #checkMissionBadgeUnlock() {
    const liveCount = this.#overallStats.getLiveMissionCount(this.#missionContainer.getMissionsCompletedThisSession());
    if (liveCount === null) return;
    const badge = BadgeAchievements.detectUnlock('missions', liveCount - 1, liveCount);
    if (badge) BadgeAchievements.showUnlockToast(badge, this.#els.foreground);
  }

  /** Hides the modal and resets the sidebar and minimap mission progress bars for the next mission. */
  hide() {
    this.#isOpen = false;
    this.#showingScreen = false;
    this.#els.holder.style.visibility = 'hidden';
    this.#els.foreground.style.visibility = 'hidden';
    this.#els.background.style.visibility = 'hidden';

    this.#missionProgressBar.update(0);
    this.#minimapMissionProgress.reset(this.#missionContainer.getCurrentMission());
  }

  /**
   * Handles a button click: opens validation, reloads explore, or starts the next mission.
   * @param {string} button - Which button was clicked: 'primary' or 'secondary'.
   */
  #closeModal(button) {
    const action = button === 'secondary' ? 'validate' : this.#primaryAction;
    if (action === 'validate') {
      window.location.replace('/validate');
    } else if (action === 'reloadExplore') {
      window.location.replace('/explore');
    } else if (action === 'exploreHere') {
      // Seed a free-exploration session (#4451) at the exact pano/heading where the route ended.
      const pos = this.#panoManager.getPosition();
      const params = new URLSearchParams({
        lat: pos.lat,
        lng: pos.lng,
        panoId: this.#panoManager.getPanoId(),
        heading: this.#panoManager.getPov().heading,
      });
      window.location.replace(`/explore?${params.toString()}`);
    } else {
      this.#missionPanel.setMessage(this.#missionContainer.getCurrentMission());
      this.#interactionLock.release('mission-complete');
      this.hide();
    }
  }

  /** Enables the buttons once the next mission can be started; the validation button is always available. */
  #updateButtonsEnabled() {
    this.#els.secondaryButton.disabled = false;
    this.#els.primaryButton.disabled = !this.#canContinue;
  }

  /** Formats a number using the locale-aware i18next number formatter. */
  #formatNumber(val) {
    return i18next.t('common:format-number', { val });
  }

  /**
   * Formats a distance for the modal's stats table.
   *
   * Not `util.longDistanceToString`: these come from turf measured in `util.turfDistanceUnits()`, so they are already
   * in the reader's units and must not be converted a second time — the string only has to name the unit.
   *
   * @param {number} distance - The distance, already in the reader's units.
   * @returns {string}
   */
  #formatDistance(distance) {
    return i18next.t('common:distance-large', { dist: this.#formatNumber(distance.toFixed(1)) });
  }

  /**
   * Formats a mission distance for the subtitle, rounded to the nearest 25 m/ft like the sidebar mission message.
   * @param {number} distanceMiles - The mission distance in miles.
   * @returns {string}
   */
  #formatMissionDistance(distanceMiles) {
    return util.distanceToString(util.math.milesToMeters(distanceMiles));
  }
}
