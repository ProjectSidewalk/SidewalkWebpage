/**
 * Renders the admin Management page (#4272): the Users table, team settings, and maintenance jobs.
 *
 * The user list (over 10k in a big city) is downloaded once, then searched, sorted, and paged in the browser: small
 * enough that every column can sort without a server trip, too big to put on the page all at once. A change shows
 * right away and reverts with a message if the server refuses it.
 */

import { ConfirmDialog } from '../common/ConfirmDialog.js';
import { util } from '../common/utilities.js';
import { AdminShell } from './AdminShell.js';

export class ManagementPage {
  /** Page-size options for the directory; the first is the default. */
  static #PAGE_SIZES = [20, 50, 100, 250];

  /** The two pagination bars (above and below the table) are kept in sync. */
  static #PAGINATION_IDS = ['mgmt-pagination-top', 'mgmt-pagination-bottom'];

  #urls;
  /** Roles an admin may assign; a user already in any other role gets a locked select. */
  #assignableRoles;
  #users = [];
  #teams = [];
  #teamsByName = new Map();
  #sort = { key: 'last_sign_in_time', dir: 'desc' };
  #filter = '';
  #page = 1;
  #pageSize = ManagementPage.#PAGE_SIZES[0];
  #accuracyFactor = 1;

  /**
   * @param {{userStatsUrl: string, setRoleUrl: string, setTeamUrl: string, teamStatusUrl: string,
   *          teamVisibilityUrl: string, clearCacheUrl: string, recalcStatsUrl: string, recalcPriorityUrl: string,
   *          recalcFunnelsUrl: string, refreshOsmWaysUrl: string, checkImageryUrl: string,
   *          recalcValidationCountsUrl: string, generateCropsUrl: string, rebuildSidewalkPresenceUrl: string,
   *          refreshPlacesUrl: string, refreshBasemapUrl: string, recountGradientStalenessUrl: string,
   *          newsSuppressionsUrl: string, bannerUrl: string, cityBannerUrl: string,
   *          globalBannerUrl: string}} urls
   * @param {string[]} assignableRoles - Role names from the backend's `Role.ADMIN_ASSIGNABLE_ROLES`.
   */
  constructor(urls, assignableRoles) {
    this.#urls = urls;
    this.#assignableRoles = assignableRoles;
  }

  async init() {
    // Wired first: these buttons need none of the data below, so they still work when it fails to load.
    this.#wireMaintenance();
    this.#wireNewsletter();
    this.#wireBanner();
    try {
      const data = await util.fetchJson(this.#urls.userStatsUrl);
      this.#users = (data && data.user_stats) || [];
      this.#teams = (data && data.teams) || [];
      this.#teamsByName = new Map(this.#teams.map((t) => [t.name, t]));
      this.#accuracyFactor = ManagementPage.#pctFactor(this.#users, 'own_validated_agreed_pct');

      this.#renderUsers();
      this.#renderTeams();
      this.#wireUsers();
      this.#wireTeams();
      this.#wireSearch();

      this.#setStatus('', false, true);
    } catch (err) {
      console.error('Management page failed to load:', err);
      this.#setStatus('Could not load management data. Please try again.', true);
    }
  }

  // --- Users ------------------------------------------------------------------------------------------------------

  /**
   * Operational column set: enough to find a user and manage them, not the analytics leaderboard (that's the
   * Contributors page). "Labeling accuracy" is the agreement rate on this user's own validated labels — the single
   * quality signal that matters operationally. `sort` extracts the comparable value; `help` becomes a header tooltip.
   */
  #columns() {
    return [
      { key: 'username', label: 'Contributor', align: 'left', sort: (u) => (u.username || '').toLowerCase() },
      { key: 'email', label: 'Email', align: 'left', sort: (u) => (u.email || '').toLowerCase() },
      { key: 'role', label: 'Role', align: 'left', sort: (u) => u.role || '' },
      { key: 'team', label: 'Team', align: 'left', sort: (u) => u.team || '' },
      { key: 'high_quality', label: 'Quality', align: 'left', sort: (u) => (u.high_quality ? 1 : 0),
        help: 'Whether this contributor is flagged high-quality. "manual" means an admin set it.' },
      { key: 'own_validated_agreed_pct', label: 'Labeling accuracy', align: 'right',
        sort: (u) => u.own_validated_agreed_pct || 0,
        help: 'Share of this user’s validated labels that validators agreed with, and how many were validated.' },
      { key: 'sign_up_time', label: 'Signed up', align: 'right', sort: (u) => AdminShell.ts(u.sign_up_time) },
      { key: 'last_sign_in_time', label: 'Last sign-in', align: 'right',
        sort: (u) => AdminShell.ts(u.last_sign_in_time) },
      { key: 'sign_in_count', label: 'Sign-ins', align: 'right', sort: (u) => u.sign_in_count || 0 },
    ];
  }

  #filteredSortedUsers() {
    const col = this.#columns().find((c) => c.key === this.#sort.key);
    const q = this.#filter.trim().toLowerCase();
    const rows = q
      ? this.#users.filter((u) => (u.username || '').toLowerCase().includes(q)
        || (u.email || '').toLowerCase().includes(q))
      : this.#users.slice();
    const dir = this.#sort.dir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      const av = col.sort(a);
      const bv = col.sort(b);
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
      return 0;
    });
    return rows;
  }

  #renderUsers() {
    const cols = this.#columns();
    const all = this.#filteredSortedUsers();
    const pageCount = Math.max(1, Math.ceil(all.length / this.#pageSize));
    const start = (this.#page - 1) * this.#pageSize;
    const rows = all.slice(start, start + this.#pageSize);

    const headCells = cols.map((c) => {
      const isSorted = c.key === this.#sort.key;
      const ariaSort = isSorted ? (this.#sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
      const arrow = isSorted ? (this.#sort.dir === 'asc' ? ' ▲' : ' ▼') : '';
      // On the button, not the <th>: the button is what takes focus, so only it can carry the description.
      const tip = c.help ? ` data-ps-tooltip="${util.escapeHTML(c.help)}"` : '';
      return `<th scope="col" class="mgmt-th${c.align === 'right' ? ' num' : ''}" aria-sort="${ariaSort}">`
        + `<button type="button" class="mgmt-sort" data-key="${util.escapeHTML(c.key)}"${tip}>`
        + `${util.escapeHTML(c.label)}`
        + `<span class="mgmt-arrow">${arrow}</span></button></th>`;
    }).join('');
    const head = `<tr>${headCells}</tr>`;

    const body = rows.map((u) => {
      const cell = (html, align) => `<td${align === 'right' ? ' class="num"' : ''}>${html}</td>`;
      return [
        `<tr data-user-id="${util.escapeHTML(u.user_id)}">`,
        cell(ManagementPage.#userLink(u), 'left'),
        cell(util.escapeHTML(u.email || ''), 'left'),
        cell(this.#roleSelect(u), 'left'),
        cell(this.#teamSelect(u), 'left'),
        cell(ManagementPage.#qualityBadge(u), 'left'),
        cell(ManagementPage.#pctCell(u.own_validated_agreed_pct, u.own_validated, this.#accuracyFactor), 'right'),
        cell(ManagementPage.#date(u.sign_up_time), 'right'),
        cell(ManagementPage.#date(u.last_sign_in_time), 'right'),
        cell((u.sign_in_count || 0).toLocaleString(), 'right'),
        '</tr>',
      ].join('');
    }).join('');

    document.getElementById('mgmt-users').innerHTML = rows.length
      ? `
        <table class="ps-table ps-table--compact contrib-table mgmt-table">
          <thead>${head}</thead>
          <tbody>${body}</tbody>
        </table>`
      : '<p class="dq-empty">No users match your search.</p>';

    this.#renderCount(all.length);
    this.#renderPagination(all.length, pageCount);
  }

  #renderCount(matched) {
    const count = document.getElementById('mgmt-user-count');
    count.textContent = matched === this.#users.length
      ? AdminShell.count(this.#users.length, 'user')
      : `${matched.toLocaleString()} of ${this.#users.length.toLocaleString()} users`;
  }

  /** Renders First/Prev/Next/Last controls, a "Page X of Y" readout, and a rows-per-page select into both bars. */
  #renderPagination(total, pageCount) {
    const from = (this.#page - 1) * this.#pageSize + 1;
    const to = Math.min(total, this.#page * this.#pageSize);
    const btn = (page, label, disabled) =>
      `<button type="button" class="ps-pager-btn" data-page="${page}"${disabled ? ' disabled' : ''}>${label}</button>`;
    const atStart = this.#page <= 1;
    const atEnd = this.#page >= pageCount;
    const sizeOpts = ManagementPage.#PAGE_SIZES.map((s) =>
      `<option value="${s}"${s === this.#pageSize ? ' selected' : ''}>${s}</option>`).join('');
    const html = total === 0
      ? ''
      : [
          '<div class="ps-pager-controls">',
          btn('first', '« First', atStart),
          btn('prev', '‹ Prev', atStart),
          `<span class="ps-pager-status">${from.toLocaleString()}–${to.toLocaleString()} of ${total.toLocaleString()} `
          + `· Page ${this.#page} of ${pageCount}</span>`,
          btn('next', 'Next ›', atEnd),
          btn('last', 'Last »', atEnd),
          '</div>',
          `<label class="ps-pager-size">Rows per page `
          + `<select class="ps-select">${sizeOpts}</select></label>`,
        ].join('');
    for (const id of ManagementPage.#PAGINATION_IDS) {
      document.getElementById(id).innerHTML = html;
    }
  }

  /** A role <select>, locked for users whose current role isn't admin-assignable. */
  #roleSelect(u) {
    const current = u.role || '';
    const assignable = this.#assignableRoles.includes(current);
    const opts = this.#assignableRoles.map((r) =>
      `<option value="${util.escapeHTML(r)}"${r === current ? ' selected' : ''}>${util.escapeHTML(r)}</option>`)
      .join('');
    if (assignable) {
      return `<select class="ps-select mgmt-select" data-kind="role" data-user-id="${util.escapeHTML(u.user_id)}" `
        + `aria-label="Role for ${util.escapeHTML(u.username)}">${opts}</select>`;
    }
    // Show the locked role as a disabled, selected option so the column still reads clearly.
    return `<select class="ps-select mgmt-select" disabled `
      + `aria-label="Role for ${util.escapeHTML(u.username)} (locked)">`
      + `<option selected>${util.escapeHTML(current)}</option></select>`;
  }

  /** A team <select>. Preselects the user's current team (matched by name); first option assigns/clears nothing. */
  #teamSelect(u) {
    const hasTeam = u.team && this.#teamsByName.has(u.team);
    const placeholder = `<option value=""${hasTeam ? '' : ' selected'} disabled>— none —</option>`;
    const opts = this.#teams.map((t) =>
      `<option value="${util.escapeHTML(t.team_id)}"${hasTeam && t.name === u.team ? ' selected' : ''}>`
      + `${util.escapeHTML(t.name)}</option>`,
    ).join('');
    return `<select class="ps-select mgmt-select" data-kind="team" data-user-id="${util.escapeHTML(u.user_id)}" `
      + `aria-label="Team for ${util.escapeHTML(u.username)}">${placeholder}${opts}</select>`;
  }

  #wireUsers() {
    const container = document.getElementById('mgmt-users');
    // Sort header clicks (delegated; survives table re-render). Sorting resets to the first page.
    container.addEventListener('click', (e) => {
      const btn = /** @type {Element} */ (e.target).closest('.mgmt-sort');
      if (!btn) return;
      const key = btn.getAttribute('data-key');
      if (this.#sort.key === key) {
        this.#sort.dir = this.#sort.dir === 'asc' ? 'desc' : 'asc';
      } else {
        this.#sort = { key, dir: ManagementPage.#defaultDir(key) };
      }
      this.#page = 1;
      this.#renderUsers();
    });
    // Role / team changes.
    container.addEventListener('change', (e) => {
      const sel = /** @type {HTMLSelectElement} */ (/** @type {Element} */ (e.target).closest('.mgmt-select'));
      if (!sel || sel.disabled) return;
      const userId = sel.getAttribute('data-user-id');
      if (sel.getAttribute('data-kind') === 'role') this.#changeRole(userId, sel);
      else this.#changeTeam(userId, sel);
    });
    // Pagination controls (delegated on each stable pagination bar — top and bottom stay in sync).
    for (const id of ManagementPage.#PAGINATION_IDS) {
      const bar = document.getElementById(id);
      bar.addEventListener('click', (e) => {
        const btn = /** @type {HTMLButtonElement} */ (/** @type {Element} */ (e.target).closest('.ps-pager-btn'));
        if (!btn || btn.disabled) return;
        const token = btn.getAttribute('data-page');
        this.#gotoPage(token);
        // Each render rebuilds the bars, so put focus back on the same button, or the nearest usable one.
        const same = /** @type {HTMLButtonElement|null} */ (bar.querySelector(`.ps-pager-btn[data-page="${token}"]`));
        const target = same && !same.disabled ? same : bar.querySelector('.ps-pager-btn:not(:disabled)');
        /** @type {HTMLElement|null} */ (target)?.focus();
      });
      bar.addEventListener('change', (e) => {
        const target = /** @type {Element} */ (e.target);
        const sel = /** @type {HTMLSelectElement} */ (target.closest('.ps-pager-size select'));
        if (!sel) return;
        this.#pageSize = parseInt(sel.value, 10);
        this.#page = 1;
        this.#renderUsers();
        /** @type {HTMLSelectElement|null} */ (bar.querySelector('.ps-pager-size select'))?.focus();
      });
    }
  }

  #gotoPage(token) {
    const pageCount = Math.max(1, Math.ceil(this.#filteredSortedUsers().length / this.#pageSize));
    if (token === 'first') this.#page = 1;
    else if (token === 'prev') this.#page = Math.max(1, this.#page - 1);
    else if (token === 'next') this.#page = Math.min(pageCount, this.#page + 1);
    else this.#page = pageCount;
    this.#renderUsers();
  }

  async #changeRole(userId, sel) {
    const user = this.#users.find((u) => u.user_id === userId);
    const previous = user.role;
    const newRole = sel.value;
    try {
      const res = await AdminShell.mutate(this.#urls.setRoleUrl, 'PUT', { user_id: userId, role_id: newRole });
      user.role = res.role || newRole;
      this.#flash(`Set ${user.username} to ${newRole}.`);
    } catch (err) {
      // Revert the control to the server's truth.
      sel.value = previous;
      this.#flash(`Could not change role: ${err.message}`, true);
    }
  }

  async #changeTeam(userId, sel) {
    const user = this.#users.find((u) => u.user_id === userId);
    const previousName = user.team;
    const teamId = parseInt(sel.value, 10);
    const team = this.#teams.find((t) => t.team_id === teamId);
    try {
      await AdminShell.mutate(`${this.#urls.setTeamUrl}?userId=${encodeURIComponent(userId)}&teamId=${teamId}`, 'PUT');
      user.team = team.name;
      this.#flash(`Assigned ${user.username} to ${team.name}.`);
    } catch (err) {
      // Revert to the previously selected team (or the placeholder).
      sel.value = previousName && this.#teamsByName.has(previousName)
        ? String(this.#teamsByName.get(previousName).team_id)
        : '';
      this.#flash(`Could not change team: ${err.message}`, true);
    }
  }

  // --- Teams ------------------------------------------------------------------------------------------------------

  #renderTeams() {
    const el = document.getElementById('mgmt-teams');
    if (!this.#teams.length) {
      el.innerHTML = '<p class="dq-empty">No teams in this city.</p>';
      return;
    }
    const head = `<tr>
      <th scope="col">Team</th><th scope="col">Description</th>
      <th scope="col">Status</th><th scope="col">Visibility</th><th scope="col">Labels</th>
    </tr>`;
    const body = this.#teams.map((t) => `
      <tr data-team-id="${util.escapeHTML(t.team_id)}">
        <td><a href="/admin/team/${util.escapeHTML(t.team_id)}">${util.escapeHTML(t.name)}</a></td>
        <td>${util.escapeHTML(t.description || '')}</td>
        <td>${ManagementPage.#toggle('status', t.team_id, t.open, 'Open', 'Closed')}</td>
        <td>${ManagementPage.#toggle('visibility', t.team_id, t.visible, 'Visible', 'Hidden')}</td>
        <td><a class="dq-validate-btn" href="/expertValidate?teams=${util.escapeHTML(t.team_id)}"
          aria-label="Validate labels from ${util.escapeHTML(t.name)}">Validate</a></td>
      </tr>`).join('');
    el.innerHTML = `
      <table class="ps-table ps-table--compact contrib-table mgmt-table">
        <thead>${head}</thead>
        <tbody>${body}</tbody>
      </table>`;
  }

  #wireTeams() {
    document.getElementById('mgmt-teams').addEventListener('click', (e) => {
      const btn = /** @type {Element} */ (e.target).closest('.mgmt-toggle');
      if (!btn) return;
      const teamId = parseInt(btn.getAttribute('data-team-id'), 10);
      const kind = btn.getAttribute('data-kind');
      const next = btn.getAttribute('data-on') !== 'true';
      if (kind === 'status') this.#toggleTeam(btn, teamId, this.#urls.teamStatusUrl, 'open', next, 'Open', 'Closed');
      else this.#toggleTeam(btn, teamId, this.#urls.teamVisibilityUrl, 'visible', next, 'Visible', 'Hidden');
    });
  }

  async #toggleTeam(btn, teamId, baseUrl, field, next, onLabel, offLabel) {
    try {
      await AdminShell.mutate(`${baseUrl}/${teamId}`, 'PUT', { [field]: next });
      this.#teams.find((t) => t.team_id === teamId)[field] = next;
      ManagementPage.#setToggle(btn, next, onLabel, offLabel);
      this.#flash(`Team ${teamId}: ${field} → ${next ? onLabel : offLabel}.`);
    } catch (err) {
      this.#flash(`Could not update team: ${err.message}`, true);
    }
  }

  // --- Banner -----------------------------------------------------------------------------------------------------

  #wireBanner() {
    const form = /** @type {HTMLFormElement|null} */ (document.getElementById('mgmt-banner-form'));
    if (!form) return;
    const globalCheckbox = /** @type {HTMLInputElement} */ (document.getElementById('mgmt-banner-global'));
    const result = /** @type {HTMLElement} */ (document.getElementById('mgmt-banner-result'));
    const save = /** @type {HTMLButtonElement} */ (document.getElementById('mgmt-banner-save'));
    globalCheckbox.disabled = true;
    save.disabled = true;

    util.fetchJson(this.#urls.bannerUrl).then((data) => {
      const isOwner = data.is_owner === true;
      document.getElementById('mgmt-banner-global-row').toggleAttribute('hidden', !isOwner);
      globalCheckbox.disabled = !isOwner;
      save.disabled = false;
      const global = data.global || null;
      const city = data.city || null;
      const selected = isOwner ? (global || city) : city;
      if (!selected) {
        globalCheckbox.checked = isOwner;
        return;
      }
      const loadSelected = (banner) => {
        const selectedBanner = banner || { message: '', link_url: '', enabled: false, landing_only: true };
        /** @type {HTMLTextAreaElement} */ (document.getElementById('mgmt-banner-message-input')).value
          = selectedBanner.message || '';
        /** @type {HTMLInputElement} */ (document.getElementById('mgmt-banner-link-input')).value
          = selectedBanner.link_url || '';
        /** @type {HTMLInputElement} */ (document.getElementById('mgmt-banner-enabled')).checked
          = selectedBanner.enabled === true;
        const landingOnly = selectedBanner.landing_only !== false;
        /** @type {HTMLInputElement} */ (form.querySelector('input[name="banner-pages"][value="landing"]')).checked
          = landingOnly;
        /** @type {HTMLInputElement} */ (form.querySelector('input[name="banner-pages"][value="all"]')).checked
          = !landingOnly;
      };
      globalCheckbox.checked = isOwner && global !== null;
      loadSelected(selected);
      globalCheckbox.addEventListener('change', () => loadSelected(globalCheckbox.checked ? global : city));
    }).catch((err) => {
      result.textContent = `Could not load banner settings: ${err.message}`;
      result.className = 'mgmt-result dq-sub mgmt-error';
      save.disabled = false;
    });

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const message = /** @type {HTMLTextAreaElement} */ (document.getElementById('mgmt-banner-message-input')).value;
      const linkUrl = /** @type {HTMLInputElement} */ (document.getElementById('mgmt-banner-link-input')).value;
      const enabled = /** @type {HTMLInputElement} */ (document.getElementById('mgmt-banner-enabled')).checked;
      const landingOnly
        = /** @type {HTMLInputElement} */ (
          form.querySelector('input[name="banner-pages"]:checked')
        ).value === 'landing';
      const url = globalCheckbox.checked ? this.#urls.globalBannerUrl : this.#urls.cityBannerUrl;
      save.disabled = true;
      try {
        await AdminShell.mutate(url, 'PUT', {
          message,
          enabled,
          landing_only: landingOnly,
          link_url: linkUrl,
        });
        result.textContent = 'Banner settings saved.';
        result.className = 'mgmt-result dq-sub';
      } catch (err) {
        result.textContent = `Could not save banner: ${err.message}`;
        result.className = 'mgmt-result dq-sub mgmt-error';
      } finally {
        save.disabled = false;
      }
    });
  }

  // --- Maintenance ------------------------------------------------------------------------------------------------

  #wireMaintenance() {
    /**
     * Wires one maintenance button: confirm, call the endpoint, report in the status region.
     *
     * @param {string} id - The button's element id.
     * @param {string} url - The endpoint to call.
     * @param {string} method - Its HTTP method.
     * @param {string} label - The action, as the status line names it.
     * @param {string | ((result: any) => string)} [done] - What the button reports on success: a trigger that
     *   answers before its job finishes can't say "Done", and one that answers with its counts hands them to a
     *   function so the admin need not open the Health panel.
     */
    const run = (id, url, method, label, done = `Done: ${label}.`) => {
      const btn = /** @type {HTMLButtonElement} */ (document.getElementById(id));
      btn.addEventListener('click', async () => {
        const confirmed = await ConfirmDialog.confirm({
          message: btn.getAttribute('data-confirm'),
          confirmText: 'Continue',
          cancelText: 'Cancel',
        });
        if (!confirmed) return;
        btn.disabled = true;
        this.#maintResult(`Running: ${label}…`);
        try {
          const result = await AdminShell.mutate(url, method);
          this.#maintResult(typeof done === 'function' ? done(result) : done);
        } catch (err) {
          this.#maintResult(`Failed: ${label} — ${err.message}`, true);
        } finally {
          btn.disabled = false;
        }
      });
    };
    run('mgmt-recalc-stats', this.#urls.recalcStatsUrl, 'POST', 'recalculate user stats');
    run('mgmt-recalc-priority', this.#urls.recalcPriorityUrl, 'POST', 'recalculate street priority');
    run('mgmt-recalc-funnels', this.#urls.recalcFunnelsUrl, 'POST', 'recalculate funnel stats');
    run('mgmt-refresh-osm-ways', this.#urls.refreshOsmWaysUrl, 'POST', 'refresh OSM way data');
    run('mgmt-check-imagery', this.#urls.checkImageryUrl, 'POST', 'check imagery');
    run('mgmt-recalc-validation-counts', this.#urls.recalcValidationCountsUrl, 'POST',
      'recalculate validation counts');
    run('mgmt-generate-crops', this.#urls.generateCropsUrl, 'POST', 'generate crops',
      'Started: generate crops. It runs in the background; Health (Owners) reports the result.');
    run('mgmt-rebuild-sidewalk-presence', this.#urls.rebuildSidewalkPresenceUrl, 'POST',
      'rebuild sidewalk presence');
    run('mgmt-refresh-places', this.#urls.refreshPlacesUrl, 'POST', 'refresh places',
      'Started: refresh places. It runs in the background; Health (Owners) reports the result.');
    run('mgmt-refresh-basemap', this.#urls.refreshBasemapUrl, 'POST', 'rebuild basemap',
      'Started: rebuild basemap. It runs in the background; Health (Owners) reports the result.');
    run('mgmt-recount-gradient-staleness', this.#urls.recountGradientStalenessUrl, 'POST',
      'recount street gradient staleness',
      (counts) => `Done: ${AdminShell.num(counts.streets_unsampled)} street(s) with no grade, `
        + `${AdminShell.num(counts.streets_stale)} sampled on an older geometry.`);
    run('mgmt-clear-cache', this.#urls.clearCacheUrl, 'PUT', 'clear server cache');
  }

  // --- Newsletter -------------------------------------------------------------------------------------------------

  /** Wires the import of bounced and spam-reported addresses: pick the file, confirm its size, send it (#5864). */
  #wireNewsletter() {
    const btn = /** @type {HTMLButtonElement} */ (document.getElementById('mgmt-news-import'));
    const picker = /** @type {HTMLInputElement} */ (document.getElementById('mgmt-news-import-file'));
    const report = (message, isError = false) => {
      const el = document.getElementById('mgmt-news-result');
      el.textContent = message;
      el.classList.toggle('error', isError);
    };
    btn.addEventListener('click', () => picker.click());
    picker.addEventListener('change', async () => {
      const file = picker.files[0];
      // Emptied so that picking the same file again, once it's fixed, still counts as a change.
      picker.value = '';
      if (!file) return;
      let suppressions;
      try {
        suppressions = JSON.parse(await file.text());
      } catch {
        suppressions = null;
      }
      if (!Array.isArray(suppressions)) {
        report(`${file.name} isn't a suppression list from sync-news-suppressions.py.`, true);
        return;
      }
      const confirmed = await ConfirmDialog.confirm({
        message: `Import ${AdminShell.num(suppressions.length)} bounced or spam-reported address(es)? `
          + 'Their accounts stop getting project news.',
        confirmText: 'Import',
        cancelText: 'Cancel',
      });
      if (!confirmed) return;
      btn.disabled = true;
      report('Importing…');
      try {
        const result = await AdminShell.mutate(this.#urls.newsSuppressionsUrl, 'POST', suppressions);
        report(`Done: ${AdminShell.num(result.updated)} account(s) updated, from `
          + `${AdminShell.num(result.addresses)} address(es). The rest needed no change or have no account.`);
      } catch (err) {
        report(`Import failed: ${err.message}`, true);
      } finally {
        btn.disabled = false;
      }
    });
  }

  // --- Search -----------------------------------------------------------------------------------------------------

  #wireSearch() {
    const input = /** @type {HTMLInputElement} */ (document.getElementById('mgmt-user-search'));
    input.addEventListener('input', () => {
      this.#filter = input.value;
      this.#page = 1;
      this.#renderUsers();
    });
  }

  // --- Networking + helpers ---------------------------------------------------------------------------------------

  #flash(message, isError = false) {
    this.#setStatus(message, isError, false);
  }

  #setStatus(message, isError, hide = false) {
    const status = document.getElementById('mgmt-status');
    status.textContent = message;
    status.classList.toggle('error', !!isError);
    status.classList.toggle('ps-hidden', hide);
  }

  #maintResult(message, isError = false) {
    const el = document.getElementById('mgmt-maint-result');
    el.textContent = message;
    el.classList.toggle('error', !!isError);
  }

  /** Numeric/date columns default to descending (biggest/most-recent first); text columns to ascending. */
  static #defaultDir(key) {
    const textKeys = ['username', 'email', 'role', 'team'];
    return textKeys.includes(key) ? 'asc' : 'desc';
  }

  static #toggle(kind, teamId, on, onLabel, offLabel) {
    return `<button type="button" class="mgmt-toggle ${on ? 'is-on' : 'is-off'}" data-kind="${kind}"
      data-team-id="${util.escapeHTML(teamId)}" data-on="${util.escapeHTML(on)}"
      aria-pressed="${util.escapeHTML(on)}">${on ? onLabel : offLabel}</button>`;
  }

  static #setToggle(btn, on, onLabel, offLabel) {
    btn.setAttribute('data-on', String(on));
    btn.setAttribute('aria-pressed', String(on));
    btn.classList.toggle('is-on', on);
    btn.classList.toggle('is-off', !on);
    btn.textContent = on ? onLabel : offLabel;
  }

  static #userLink(u) {
    const name = u.username || u.user_id || 'Unknown';
    return `<a href="/admin/user/${encodeURIComponent(name)}">${util.escapeHTML(name)}</a>`;
  }

  /** A High/Low quality pill, tagged "manual" when an admin set the quality by hand (high_quality_manual is set). */
  static #qualityBadge(u) {
    const badge = u.high_quality
      ? '<span class="contrib-badge contrib-badge--high">High</span>'
      : '<span class="contrib-badge contrib-badge--low">Low</span>';
    const manual = u.high_quality_manual !== null && u.high_quality_manual !== undefined;
    if (!manual) return badge;
    return `${badge} <span class="mgmt-manual-tag" tabindex="0"
      data-ps-tooltip="Quality set manually by an admin">manual</span>`;
  }

  /** "92% of 120", or "—" when there's nothing validated to base the rate on. */
  static #pctCell(pct, n, factor) {
    if (!(n > 0)) return '<span class="dq-sub">—</span>';
    return `${Math.round((pct || 0) * factor)}% <span class="dq-sub">of ${n.toLocaleString()}</span>`;
  }

  static #pctFactor(rows, field) {
    const maxVal = rows.reduce((m, u) => Math.max(m, u[field] || 0), 0);
    return maxVal <= 1 ? 100 : 1;
  }

  static #date(iso) {
    if (!iso) return '<span class="dq-sub">—</span>';
    const t = Date.parse(iso);
    if (isNaN(t)) return '<span class="dq-sub">—</span>';
    return new Date(t).toLocaleDateString();
  }
}
