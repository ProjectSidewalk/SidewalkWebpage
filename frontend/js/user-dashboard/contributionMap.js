/**
 * The shared PSMap choropleth (audited streets + label points) a dashboard shows for one mapper: the signed-in user's
 * own on the dashboard, another mapper's on the public profile, from whichever streets/labels endpoints the caller
 * names.
 */
import { createPSMap } from '../ps-map/createPSMap.js';
import { MapSidebarFilter } from '../ps-map/MapSidebarFilter.js';
import { createSequentialLabelNavigator } from '../ps-map/sequentialLabelNavigator.js';

/**
 * Loads the map into the existing `#<mapId>` holder once translations are ready.
 *
 * Map labels are hoverable/clickable and open the shared label-detail popup, exactly like LabelMap, so the page must
 * expose `window.udLabelPopupReady`, a Promise resolving to its LabelPopup instance (or null if its init failed, which
 * leaves clicks as harmless no-ops).
 *
 * With `sequentialPaging`, the popup's prev/next arrows step through the map's labels in the order they were added,
 * within the sidebar's filters (#6191). The page must render those arrows (`withPaging` on its labelPopup include).
 *
 * @param {{mapId: string, streetsURL: string, labelsURL: string, sequentialPaging?: boolean}} opts
 * @returns {Promise<?object>} The map, or null if it failed to load, so an awaiting section is never left hanging.
 */
export function loadContributionMap({ mapId, streetsURL, labelsURL, sequentialPaging = false }) {
  return new Promise((resolve) => {
    window.appManager.ready(async () => {
      const params = {
        mapName: mapId,
        titleKey: 'dashboard:contribution-map-title',
        zoomCorrection: -0.5,
        regionsURL: '/regions',
        completionRatesURL: '/regions/completionRates',
        streetsURL,
        labelsURL,
        regionFillMode: 'singleColor',
        regionTooltip: 'none',
        regionFillColor: '#5d6d6b',
        regionFillOpacity: 0.1,
        uiSource: 'UserMap',
        navigationControlPosition: 'top-right',
        // The legend is supporting detail on a dashboard, not the point of the page, so the map gets the room.
        sidebarStartsCollapsed: true,
        // Every street in this feed is one the mapper audited, so there is no unaudited arm to grey out here; the
        // flag's only effect is turning on the dashed rendering for streets that need a re-audit (#4384).
        differentiateUnauditedStreets: true,
      };
      // Label hover/click in AddLabelsToMap only activates when a popupLabelViewer is present. This thin adapter
      // resolves the host page's popup lazily at click time, so map setup can't race popup init.
      params.popupLabelViewer = {
        showLabel: async (labelId, uiSource) => {
          const popup = await window.udLabelPopupReady;
          if (!popup) return;
          await popup.showLabel(labelId, uiSource);
        },
      };
      try {
        const m = await createPSMap(params);
        const sidebarFilter = new MapSidebarFilter(m[0], m[4], { highQualityFilter: false });
        // The map starts on the tracker's stock filters, which the constructor assumes the sidebar matches, but an
        // admin's view renders "incorrect" checked (#6191). One pass with no changes reads the sidebar as rendered.
        sidebarFilter.applyState();
        if (sequentialPaging) {
          // The feed is loaded whole by now and never refetched, so the navigator reads it once.
          const nav = createSequentialLabelNavigator(m[4], {
            isCandidate: (type, feature) => Boolean(sidebarFilter.matchesFilters(type, feature)),
          });
          // Not awaited, so the map's own setup below never waits on the popup; a failed or missing popup has no
          // arrows. The `?.` and the catch keep either from costing the map its setup or leaving an unhandled
          // rejection, as the click adapter above tolerates a missing popup.
          window.udLabelPopupReady
            ?.then((popup) => popup?.setNearbyNavigator(nav))
            .catch((e) => console.error('Label paging setup failed', e));
        }
        resolve(m[0]);
        // Wheel/trackpad zooms the map whenever the pointer is over it, and scrolls the page everywhere else.
        const map = m[0];
        map.scrollZoom.disable();
        const holder = document.getElementById(`${mapId}-holder`);
        holder.addEventListener('mouseenter', () => map.scrollZoom.enable());
        holder.addEventListener('mouseleave', () => map.scrollZoom.disable());
      } catch (e) {
        console.error('Contribution map failed to load', e);
        resolve(null);
      }
    });
  });
}
