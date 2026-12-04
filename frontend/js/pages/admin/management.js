/** Entry point for the admin dashboard's management page. */
import '../../../css/components/pager.css';
import { ManagementPage } from '../../admin-dashboard/ManagementPage.js';

const data = document.getElementById('page-entry').dataset;
new ManagementPage({
  userStatsUrl: '/adminapi/getUserStats',
  setRoleUrl: '/adminapi/setRole',
  setTeamUrl: '/userapi/setUserTeam',
  teamStatusUrl: '/adminapi/updateTeamStatus',
  teamVisibilityUrl: '/adminapi/updateTeamVisibility',
  clearCacheUrl: '/adminapi/clearPlayCache',
  recalcStatsUrl: '/adminapi/updateUserStats',
  recalcPriorityUrl: '/adminapi/recalculateStreetPriority',
  recalcFunnelsUrl: '/adminapi/updateFunnelStats',
  refreshOsmWaysUrl: '/adminapi/refreshOsmWayData',
  checkImageryUrl: '/adminapi/checkImagery',
  recalcValidationCountsUrl: '/adminapi/recalculateValidationCounts',
  generateCropsUrl: '/adminapi/generateCrops',
  rebuildSidewalkPresenceUrl: '/adminapi/rebuildSidewalkPresence',
  refreshPlacesUrl: '/adminapi/refreshPlaces',
  refreshBasemapUrl: '/adminapi/refreshBasemap',
  recountGradientStalenessUrl: '/adminapi/recountStreetGradientStaleness',
  newsSuppressionsUrl: '/adminapi/newsEmailSuppressions',
}, JSON.parse(data.assignableRoles)).init();
