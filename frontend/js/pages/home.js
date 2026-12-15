/** Entry point for the landing page. */
import '../homepage.js';
import { LandingValidationGrid } from '../LandingValidationGrid.js';
import { AccessScoreSpotlight } from '../AccessScoreSpotlight.js';
import { util } from '../common/utilities.js';
import '../../css/components/deployment-map.css';
// The map containers are in the page's HTML, so their sizing can't wait for the lazily loaded map code.
import '../../css/components/map-frame.css';

// The map stack (maplibre-gl + turf + ps-map) is most of this page's JS, for two maps well below the fold. It stays
// out of the page's load path and is pulled in on the visitor's first interaction (#4486), so it's there by the time
// they scroll to a map. The dynamic import makes ps-map and its libraries a chunk of their own.
util.onFirstInteractionOrIdle(() => {
  util.importOrReload(() => import('../ps-map/createPSMap.js')).then(({ createPSMap }) => {
    // createPSMap reads translated strings, so it still waits on the app's i18next setup.
    window.appManager.ready(() => {
      createPSMap({
        mapName: 'landing-choropleth',
        titleKey: 'common:map.title',
        scrollWheelZoom: false,
        regionsURL: '/regions',
        completionRatesURL: '/regions/completionRates',
        regionFillMode: 'completionRate',
        regionTooltip: 'completionRate',
      }).then((m) => {
        /** @type {any} */ (window).choropleth = m[0];
      });
      createPSMap({
        mapName: 'deployment-map',
        titleKey: 'common:cities-map.title',
        scrollWheelZoom: false,
        loadCities: true,
        logClicks: true,
      }).then((m) => {
        /** @type {any} */ (window).deploymentMap = m[0];
      });
    });
  }).catch((e) => console.error('Failed to load the landing page maps', e));
});

// Gets all translations before setting up the grid, which reads translated strings as it builds each card. The grid
// renders its skeletons immediately to reserve layout, then fills itself on the first interaction.
window.appManager.ready(() => {
  new LandingValidationGrid(document.getElementById('landing-validation-container'));
  new AccessScoreSpotlight(document.getElementById('access-score-spotlight-container'));
});
