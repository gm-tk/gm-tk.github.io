/**
 * PanelsBuilder.js
 * ===========================================================================
 * WHAT THIS FILE DOES:
 * Builds the multi-PANEL page scaffolding used by two families of module
 * templates: "Fundamentals" templates (which split a page into numbered
 * PHASES — Phase 1, Phase 2, etc — each shown as its own panel) and
 * "Inquiry" templates (which split a page into TABS/crumbs, each a numbered
 * step in an inquiry process). Four static methods:
 *
 *   - fundamentalsPanels(body, opts)  wraps a Fundamentals-template page's
 *         body HTML into a series of `div.fundamentalsPanel` blocks, cut at
 *         SENTINEL markers that ConvertPage (the caller) inserted earlier in
 *         the pipeline to mark where each phase begins. Handles three
 *         different ways writers mark up their phases across different
 *         subject families: the "HPFUN" family's [New tab] tag, the "SSFUN"
 *         family's [LESSON]-phase tag, and the "TEFUN" family's plain
 *         phase-text markers — each paired with the .phases navigation strip
 *         + .introduction wrapper the human-built pages always include. Data:
 *         body_region.fundamentals_panels. (The sentinel-insertion logic and
 *         the env toggles that gate WHICH sentinel gets used — FUNDPANEL_OFF
 *         / FUNDPHASE_OFF — stay behind in ConvertPage, since they're part of
 *         deciding whether to call this method at all, not part of building
 *         the panels once called.)
 *   - phaseNavTiles(panelSegs)  builds the phaseLink "picture tile" row (one
 *         clickable tile per phase, usually with an image) plus the .phases
 *         navigation strip that the human-built pages always pair with a
 *         Fundamentals overview page (env PHASETILES_OFF)
 *   - inquiryPanels(body, opts)  wraps an Inquiry-template page's body HTML
 *         into the tabbed scaffold used by that template family: a
 *         `div.crumbs` navigation bar plus one `div.inquiryPanel` per step.
 *         Handles three writer conventions: the "BLL" family's [Tab N] tags,
 *         the "CED" family's page-split mode (where each tab is really its
 *         own sub-page), and the "TWHA"/"TWHK" family's heading-label mode
 *         (where each panel's own first heading becomes its crumb label).
 *         Data: body_region.inquiry_tabs. (Again, the caller-side toggles
 *         that gate which mode is used — INQUIRYTABS_OFF / HEADINGLABEL_OFF —
 *         stay behind in ConvertPage.)
 *   - detectInquiryCed(page, tpl)  scans the WHOLE page's item stream (not
 *         just the body) to detect the "CED" [page N]-split inquiry
 *         sub-family and capture its crumb labels, since that family's crumb
 *         list can appear either inside the menu or inside the body
 *         depending on the module (env CEDPAGE_OFF / CEDCONSUMED_OFF)
 *
 * WHY SEPARATE FILE:
 * Panel building lives in its own file, apart from ContentConverter (the
 * class that emits the rest of the page body), because it's a clean,
 * self-contained unit: it has NO shared state with the
 * rest of the converter (no instance fields of its own), and the sentinel-
 * insertion machinery that decides WHEN to call these methods stays behind in
 * ContentConverter/ConvertPage, which calls the entry points above at the
 * right points during page assembly.
 *
 * WHEN TO WORK HERE:
 * Any time a Fundamentals-template phase panel or an Inquiry-template tabbed
 * panel renders with the wrong navigation, the wrong number of panels, a
 * missing picture tile, or the wrong crumb label. The layout rules themselves
 * live in Emit_Templates.json's `body_region.fundamentals_panels` and
 * `body_region.inquiry_tabs` sections and are read by the methods above; most
 * fixes are a data change there plus the minimal method logic needed to apply
 * it.
 * ===========================================================================
 */

class PanelsBuilder {

	/**
	 * Wraps a Fundamentals-template page's body HTML into
	 * `div.fundamentalsPanel phase="N"` panels, cut at the sentinel markers
	 * that ConvertPage inserted earlier in the pipeline (in fundamentals
	 * mode). Which sentinel is present in the body tells this method WHICH
	 * of three writer conventions it's dealing with (see the three branches
	 * inside the method body below — the [New tab] HPFUN family, the
	 * [LESSON]-phase SSFUN family, or the plain-text-marker TEFUN family) —
	 * each is handled by its own code path further down.
	 *
	 * For the [New tab] (HPFUN) convention specifically: the first non-empty
	 * segment becomes the introduction panel (using the `intro_class` CSS
	 * class), and the rest become numbered content panels (using
	 * `panel_class`), numbered phase 1..N.
	 *
	 * AUTO-SCOPED: a page body containing NONE of the three sentinels (e.g.
	 * the SSFUN activity-group family, the XFUN [H1] family, or any ordinary
	 * non-fundamentals page) is returned completely unchanged. Whichever
	 * sentinel IS found is ALWAYS consumed during processing (either
	 * split-and-rewrapped into panels, or split-and-rejoined) so a sentinel
	 * marker can never leak out into the final rendered HTML by accident.
	 *
	 * @param {string} body - the page's already-rendered body HTML,
	 *   containing zero or more sentinel markers
	 * @param {Object} opts
	 * @param {boolean} opts.on - whether fundamentals-panel mode is active
	 *   for this page at all (decided by the caller; when false, this method
	 *   just strips any stray sentinels and returns the body as-is)
	 * @param {string} [opts.sentinel] - the HPFUN [New tab] sentinel string
	 * @param {string} [opts.lessonSentinel] - the SSFUN [LESSON]-phase
	 *   sentinel string
	 * @param {string} [opts.phaseTextSentinel] - the TEFUN plain phase-text
	 *   sentinel string
	 * @param {Object} [opts.run] - the conversion run context
	 * @returns {string} the body HTML, now wrapped into panels (or
	 *   unchanged, if no sentinel was found)
	 *
	 * Data: body_region.fundamentals_panels. Env FUNDPANEL_OFF (checked by
	 * the caller before even calling this method, via the `on` flag above).
	 */
	static fundamentalsPanels(body, { on, sentinel, lessonSentinel, phaseTextSentinel, run, levelRow, levelLabels } = {}) {
		const cfg = DataService.Data.EmitTemplates.body_region.fundamentals_panels;
		const sent = sentinel || (cfg && cfg.sentinel) || "<!--CV2_FUNDPANEL-->";
		const lsent = lessonSentinel || (cfg && cfg.lesson_sentinel) || "<!--CV2_FUNDPHASE-->";
		const ptsent = phaseTextSentinel
			|| (cfg && cfg.phase_text && cfg.phase_text.sentinel) || "<!--CV2_FUNDPHASETEXT-->";
		const strip = (s) => s.split(sent).join("").split(lsent).join("").split(ptsent).join("");
		if (!on || !cfg || cfg.enabled === false) return strip(body);

		// THE "TEFUN" PHASE-TEXT CONVENTION: this family marks phase boundaries with
		// plain phase-text markers rather than a bracketed [tag]. Builds a
		// div.phases navigation strip (one tile per phase) + a div.introduction
		// wrapping the pre-phase content + one plain div.fundamentalsPanel per
		// phase — with NO generated heading, since the writer's own [H3] heading
		// (e.g. "Plan it!") already serves as the phase's title. segs[0] is the
		// introduction content; every later segment is one phase. This is a
		// DIFFERENT shape than the HPFUN convention below (which turns the intro
		// into its own numbered panel) and the SSFUN convention below (which
		// prepends a generated "<h3>Phase N</h3>" heading to each panel).
		if (body.includes(ptsent)) {
			const pc = cfg.phase_text || {};
			const segs = body.split(ptsent);
			const intro = segs[0].trim();
			const panelSegs = segs.slice(1).map((s) => s.trim()).filter((s) => s.length);
			if (!panelSegs.length) return strip(body);
			const n = panelSegs.length;
			// SOME modules in this family author their phases as an accordion widget
			// instead of plain phase-text markers — the writer's [Accordion]/
			// [Accordion N] tags become the phase boundaries there instead. When this
			// module has a matching row in the accordion_delimiter registry (see
			// #phaseTextDialectRow below), use the ACCORDION-AS-PHASES nav/tile variant
			// instead of the plain nav/tiles built below: nav labels come from each
			// panel's own FIRST heading (a writer's short heading may be their own
			// abbreviation of a longer body sentence — that's a faithful reproduction
			// of an editorial choice, not something to "fix"), and the tile row shows
			// ALL phases together in ONE row of `col-md-4 col-6` phaseLink tiles inside
			// a `row phaseContainer noPhase` container, each tile using `alt="Phase N"`.
			// This is a DIFFERENT tile/nav shape than both phaseNavTiles() and
			// newTabNav() below. A module with NO matching registry row takes the
			// plain phase-text path immediately below instead, completely unchanged.
			// Data: fundamentals_panels.phase_text.accordion_delimiter.
			// Env FUNPANACC_OFF disables this accordion-as-phases variant.
			const accRow = this.#phaseTextDialectRow(run);
			let nav, tilesRow;
			// LEVEL-PAGE dialect (the CHFUN "[PAGE N Novice]" family):
			// the caller (ContentConverter's level-pages pre-pass) supplies the
			// LEVEL names as the nav/tile labels and the matched registry row's
			// own tile templates. Data: fundamentals_panels.level_pages.
			// Env LEVELPAGE_OFF (the caller never passes levelRow when set).
			if (levelRow) {
				({ nav, tilesRow } = this.#levelPagesNav(panelSegs, levelRow, pc, levelLabels, run));
			} else if (accRow) {
				({ nav, tilesRow } = this.#phaseTextDialect(panelSegs, intro, accRow, pc));
			} else {
				nav = (pc.phases_nav_open || "<div class=\"phases\">") + "\n";
				for (let i = 1; i <= n; i++)
					nav += Utils.FillTemplate(pc.phases_nav_item || "<div phase=\"{n}\">\n<p>Phase {n}</p>\n</div>",
						{ n: String(i) }) + "\n";
				nav += (pc.phases_nav_close || "</div>");
				// Append the phaseLink picture-tile row inside .introduction — the
				// human-built pages always pair these phase panels with a picture-tile
				// row like this. Env PHASETILES_OFF makes phaseNavTiles() return an
				// empty tilesRow, so introBlock below falls back to its plain form
				// (just the intro content, no tile row).
				({ tilesRow } = this.phaseNavTiles(panelSegs));
			}
			// Level pages: the human nests the phaseLink tile row
			// INSIDE the introduction's own content column (not as a sibling
			// row after it) — when the registry row asks for that and the intro
			// actually ends with a closed row>col pair, tuck the tile row in
			// just before those two closing tags. Any other shape falls back to
			// the plain "tiles after the intro" form below.
			let introInner;
			if (levelRow && levelRow.tiles_inside_col !== false && tilesRow
				&& /<\/div>\s*<\/div>\s*$/.test(intro)) {
				introInner = intro.replace(/(<\/div>\s*<\/div>\s*)$/, tilesRow + "\n$1");
			} else {
				introInner = [intro, tilesRow].filter(Boolean).join("\n");
			}
			const introBlock = introInner
				? (pc.intro_open || "<div class=\"introduction\">") + "\n" + introInner + "\n" + (pc.intro_close || "</div>")
				: "";
			const panels = panelSegs.map((seg, i) =>
				Utils.FillTemplate(pc.panel_open || "<div class=\"fundamentalsPanel\" phase=\"{phase}\">",
					{ phase: i + 1 }) + "\n" + seg + "\n" + (pc.panel_close || "</div>"));
			// Run strip() over the WHOLE assembled output, not just the individual
			// panels: a module that mixes BOTH the [New tab] sentinel AND the plain
			// phase-text marker in the same document (e.g. modules MXFUN02/03) can
			// leave a leftover [New tab] sentinel sitting in segs[0] (the
			// pre-"Phase N" introduction), which would otherwise leak out as an
			// invisible HTML comment nobody notices — real junk in the output, even
			// though it's harmless to any visible rendering. Calling strip() on the
			// full assembled string is a safe no-op for a page that has nothing left
			// to strip (like a pure TEFUN-only page), so doing it unconditionally
			// here is both safe and simpler than tracking which case applies.
			return strip(nav + "\n" + (introBlock ? introBlock + "\n" : "") + panels.join("\n"));
		}

		// SSFUN [LESSON]-PHASE family: each segment after a phase sentinel is a plain
		// fundamentalsPanel (NO introduction) led by a generated "<h3>Phase N</h3>"
		// heading (the human's heading). The pre-content (overview) stays before them.
		if (body.includes(lsent)) {
			const pc = cfg.phase_text || {};
			const segs = body.split(lsent);
			const pre = segs[0].trim();
			const panelSegs = segs.slice(1).map((s) => s.trim()).filter((s) => s.length);
			if (!panelSegs.length) return strip(body);
			const panels = panelSegs.map((seg, i) =>
				Utils.FillTemplate(cfg.panel_open, { cls: cfg.panel_class, phase: i + 1 }) + "\n"
				+ Utils.FillTemplate(cfg.phase_heading || "<h3>Phase {n}</h3>", { n: String(i + 1) }) + "\n"
				+ seg + "\n" + cfg.panel_close);
			// Pair these panels with the .phases navigation strip and the
			// .introduction wrapper (holding the pre-content plus the phaseLink
			// tiles) that the human-built pages always ship alongside them. This is
			// self-scoping (keyed directly on panelSegs, so it only fires when there
			// actually are phase panels); env PHASETILES_OFF makes phaseNavTiles()
			// return empty strings for both, so the output below falls back to its
			// plain original form (no nav, no tile row).
			const { nav, tilesRow } = this.phaseNavTiles(panelSegs);
			if (nav || tilesRow) {
				const introInner = [pre, tilesRow].filter(Boolean).join("\n");
				const introBlock = introInner
					? (pc.intro_open || "<div class=\"introduction\">") + "\n" + introInner + "\n" + (pc.intro_close || "</div>")
					: "";
				return strip((nav ? nav + "\n" : "") + (introBlock ? introBlock + "\n" : "") + panels.join("\n"));
			}
			return strip((pre ? pre + "\n" : "") + panels.join("\n"));
		}

		// THE "HPFUN" [New tab] CONVENTION: segs[0] is the overview/menu content the
		// writer left above the [Fundamental content] marker (this is NOT a panel —
		// it's ordinary overview content); the PANELS are the segments AFTER each
		// [New tab] marker, with the first of them treated as the introduction panel.
		if (!body.includes(sent)) return strip(body);
		const segs = body.split(sent);
		const pre = segs[0].trim();
		const panelSegs = segs.slice(1).map((s) => s.trim()).filter((s) => s.length);
		if (!panelSegs.length) return strip(body);
		// Pair the .phases nav + phaseLink tile grid with these [New tab] panels too
		// (see module HPFUN903 for an example) — the same kind of nav/tile pairing
		// the TEFUN/SSFUN conventions get above, but built by a dedicated
		// newTabNav() method (below) since this family's tile layout differs
		// slightly. Nav labels come from each panel's own first heading; tiles
		// cover the CONTENT phases only, and get appended INSIDE the intro panel,
		// after its own content (matching where the human-built pages put them).
		// This is scoped to a registry of known-good subject families — a module
		// with no matching registry row (e.g. one whose panels don't cleanly map
		// to real phases) is left completely unchanged, using the original plain
		// form built above. Data: fundamentals_panels.new_tab_nav.
		// Env FUNNAV_OFF disables this nav/tile pairing.
		const nt = this.newTabNav(panelSegs, run);
		const panels = panelSegs.map((seg, i) =>
			Utils.FillTemplate(cfg.panel_open, { cls: i === 0 ? cfg.intro_class : cfg.panel_class, phase: i + 1 })
			+ "\n" + (i === 0 && nt.tilesRows ? seg + "\n" + nt.tilesRows : seg) + "\n" + cfg.panel_close);
		return (nt.nav ? nt.nav + "\n" : "") + (pre ? pre + "\n" : "") + panels.join("\n");
	};

	/**
	 * Looks up the accordion_delimiter registry row for this module, or
	 * null if none exists. Uses the same specific-to-general lookup pattern
	 * used across the converter: this exact module's series override →
	 * its subject|template_phase group (with the phase value normalised
	 * through skeleton.template_attr_map first).
	 *
	 * This is what gates the phase-text branch's accordion-as-phases
	 * nav/tile variant above — a module with no matching row (e.g. the
	 * TEFUN/SCFUN/ARFUN/ENFUN families, which don't use the accordion
	 * convention) falls through to the plain phase-text nav/tile form
	 * instead, completely unaffected by this method.
	 *
	 * @param {Object} run - the conversion run context
	 * @returns {Object|null} the registry row, or null
	 *
	 * Env FUNPANACC_OFF or FUNDPHASE_OFF both disable this lookup (either
	 * one alone is enough to force a null return).
	 */
	/**
	 * A panel segment as the TILE picture search sees it: the speech bubble's CHARACTER picture
	 * (the WJ cohort's Kea, speechBubble.text_only.kea_character.tile_skip_src) is never a tile's
	 * picture — the gold's tiles carry their own stock pictures — so it is hidden from the search only.
	 * Env toggle: SBKEA_OFF (with the Kea bubble itself)
	 */
	static #tileSeg(s) {
		const k = DataService.Data.EmitTemplates.interactive_builders?.speechBubble?.text_only?.kea_character;
		const skip = k && k.enabled !== false && k.tile_skip_src ? String(k.tile_skip_src) : "";
		// a slideshow placeholder with no name is no picture for a phase tile (_numbered_panels.slide_forms; env SLIDEFORMS_OFF)
		const sf = DataService.Data.EmitTemplates.interactive_builders?._numbered_panels?.slide_forms;
		if (s && sf && sf.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[sf.env ?? "SLIDEFORMS_OFF"])) { const t = String(s).replace(/<div class="front">\s*<img\b[^>]*>(?:\s*<!--[\s\S]*?-->)?/gi, '<div class="front">'); s = (/<img\b/i.test(t) ? t : String(s)).replace(/(<div class="item image">\s*)(?:<!--\s*)?<img\b[^>]*text=photo"[^>]*>(?:\s*<!--[\s\S]*?-->)?/gi, "$1"); }
		// nor is a card's picture the writer only described (_numbered_panels.late_sets.set_above; its own env)
		const sa = DataService.Data.EmitTemplates.interactive_builders?._numbered_panels?.late_sets?.set_above;
		if (s && sa?.enabled && !(typeof process !== "undefined" && process.env && process.env[sa.env])) s = String(s).replace(/(<div class="front[^"]*">\s*)<img\b[^>]*(?:\?text=|images\/)photo"[^>]*>(?:\s*<!--[\s\S]*?-->)?/gi, "$1");
		// nor a picture that is part of a quiz's question (_numbered_panels.late_sets.quiz; its own env)
		const qz = DataService.Data.EmitTemplates.interactive_builders?._numbered_panels?.late_sets?.quiz;
		if (s && qz?.tile_skip && !(typeof process !== "undefined" && process.env && process.env[qz.env])) s = String(s).replace(new RegExp(qz.tile_skip, "gi"), "$1");
		if (!skip || !s) return s || "";
		return String(s).replace(/<img\b[^>]*>/gi, (im) => (im.includes(skip) ? "" : im));
	}

	static #phaseTextDialectRow(run) {
		const acc = DataService.Data.EmitTemplates.body_region.fundamentals_panels?.phase_text?.accordion_delimiter;
		if (!acc || acc.enabled === false || !run) return null;
		if (typeof process !== "undefined" && process.env
			&& (process.env.FUNPANACC_OFF || process.env.FUNDPHASE_OFF)) return null;
		const reg = acc.registry || {};
		if (reg.series && reg.series[run.moduleCode]) return reg.series[run.moduleCode];
		const subj = (run.moduleCode || "").match(/^[A-Za-z]+/)?.[0] || "";
		const rawPhase = run.resolvedRules?.template_phase ?? "";
		const phase = DataService.Data.EmitTemplates.skeleton?.template_attr_map?.[rawPhase] ?? rawPhase;
		const lk = `${subj}|${phase}`.toLowerCase();
		const hit = Object.keys(reg.groups || {}).find((k) => k.toLowerCase() === lk);
		return hit ? reg.groups[hit] : null;
	};

	/**
	 * Builds the accordion-as-phases nav/tile variant (the THIRD distinct
	 * nav/tile layout in this file, alongside phaseNavTiles() and
	 * newTabNav() below — see module XFUN01 for an example that uses this
	 * exact form):
	 *   - nav: one `<div phase=N><p>{label}</p>` entry per PANEL, where the
	 *     label is taken from each panel's FIRST heading (using only the
	 *     English half, before any ' | ' separator; falls back to a plain
	 *     "Phase {n}" string if the panel has no heading)
	 *   - tiles: ALL phases (including phase 1) shown together in ONE
	 *     `row phaseContainer noPhase` row of `col-md-4 col-6` phaseLink
	 *     tiles, each using `alt="Phase N"` (NOT the heading label)
	 *
	 * Each tile's image comes from that panel's own first content <img> src,
	 * falling back to any other panel's first image, and finally to the
	 * introduction's first image if nothing else is found — every human-
	 * built tile carries SOME image, even though the exact image chosen for
	 * a given tile is an editorial decision made when the page was first
	 * built (not something derivable from the Writers Template), so this
	 * fallback chain just avoids ever rendering a tile with no image at all.
	 * All of the HTML shapes involved (the nav item template, the tile
	 * template, etc) come from the matched registry row, passed in as `row`.
	 *
	 * @param {string[]} panelSegs - the rendered HTML for each phase panel
	 * @param {string} intro - the rendered HTML for the introduction segment
	 * @param {Object} row - the matched accordion_delimiter registry row
	 * @param {Object} pc - the phase_text config block (for the shared nav
	 *   open/close template strings)
	 * @returns {{nav: string, tilesRow: string}}
	 */
	static #phaseTextDialect(panelSegs, intro, row, pc) {
		const n = panelSegs.length;
		const firstHeading = (html) => {
			const m = /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(html || "");
			if (!m) return "";
			const txt = m[1].replace(/<[^>]+>/g, "").trim();
			return txt.split(/\s*\|\s*/)[0].trim();
		};
		const labels = panelSegs.map((s, i) => {
			if (row.label_mode === "heading") {
				const h = firstHeading(s);
				if (h) return h;
			}
			return Utils.FillTemplate(row.label_fallback || "Phase {n}", { n: String(i + 1) });
		});
		let nav = (pc.phases_nav_open || "<div class=\"phases\">") + "\n";
		for (let i = 0; i < n; i++)
			nav += Utils.FillTemplate(row.phases_nav_item || "<div phase=\"{n}\">\n<p>{label}</p>\n</div>",
				{ n: String(i + 1), label: labels[i] }) + "\n";
		nav += (pc.phases_nav_close || "</div>");
		let fallbackImg = "";
		for (const s of [...panelSegs, intro || ""]) {
			const fm = /<img\b[^>]*\bsrc="([^"]*)"/i.exec(PanelsBuilder.#tileSeg(s));
			if (fm) { fallbackImg = fm[1]; break; }
		}
		const tiles = [];
		for (let i = 0; i < n; i++) {
			const num = String(i + 1);
			const m = /<img\b[^>]*\bsrc="([^"]*)"/i.exec(PanelsBuilder.#tileSeg(panelSegs[i]));
			const src = m ? m[1] : fallbackImg;
			let tile = Utils.FillTemplate(
				row.tile_open || "<div class=\"col-md-4 col-6\">\n<div class=\"phaseLink\" phase=\"{n}\">\n<h3>{label}</h3>",
				{ n: num, label: labels[i] });
			if (src) tile += "\n" + Utils.FillTemplate(
				row.tile_img || "<img class=\"phaseImg\" src=\"{src}\" alt=\"Phase {n}\">",
				{ src, label: labels[i], n: num });
			tile += "\n" + (row.tile_close || "</div>\n</div>");
			tiles.push(tile);
		}
		const tilesRow = tiles.length
			? (row.tiles_open || "<div class=\"row phaseContainer noPhase\">") + "\n"
				+ tiles.join("\n") + "\n" + (row.tiles_close || "</div>")
			: "";
		return { nav, tilesRow };
	};

	/**
	 * Builds the LEVEL-PAGES nav/tile variant (the CHFUN
	 * "[PAGE N Novice]" family; the FOURTH distinct nav/tile layout in this
	 * file). The labels are the writers' own LEVEL NAMES ("Novice",
	 * "Emergent", …), captured by ContentConverter's level-pages pre-pass and
	 * passed straight in — they are NOT derived from panel headings here.
	 * Tiles show ALL levels in one row; each tile's image is that level
	 * panel's own first content <img> (keeping that image's own alt text —
	 * the human's tiles reuse the source image's alt); a panel with no image
	 * ships a text-only tile (which exact image belongs on which tile is an
	 * editorial decision, so nothing is invented).
	 *
	 * All HTML shapes come from the matched level_pages registry row.
	 *
	 * @param {string[]} panelSegs - the rendered HTML for each level panel
	 * @param {Object} row - the matched level_pages registry row
	 * @param {Object} pc - the phase_text config block (shared nav open/close)
	 * @param {string[]} [labels] - the level names, in panel order
	 * @returns {{nav: string, tilesRow: string}}
	 *
	 * Data: fundamentals_panels.level_pages. Env LEVELPAGE_OFF (the caller
	 * never reaches this method when set).
	 */
	static #levelPagesNav(panelSegs, row, pc, labels, run) {
		const n = panelSegs.length;
		const lab = (i) => (labels && labels[i]) || `Phase ${i + 1}`;
		let nav = (pc.phases_nav_open || "<div class=\"phases\">") + "\n";
		for (let i = 0; i < n; i++)
			nav += Utils.FillTemplate(row.phases_nav_item || "<div phase=\"{n}\">\n<p>{label}</p>\n</div>",
				{ n: String(i + 1), label: lab(i) }) + "\n";
		nav += (pc.phases_nav_close || "</div>");
		// fallback image: the first content <img> anywhere in the module's
		// panels, so every tile carries SOME image whenever the module has any
		// (which image belongs on which tile is an editorial choice, so a
		// panel's OWN first image always wins when it has one)
		let fallback = null;
		for (const s of panelSegs) {
			const fm = /<img\b[^>]*>/i.exec(PanelsBuilder.#tileSeg(s));
			if (fm) { fallback = fm[0]; break; }
		}
		const tiles = [];
		for (let i = 0; i < n; i++) {
			const num = String(i + 1);
			// the picture the writer named for this tile outranks the panel's first picture
			const own = run?.tileImages?.[num];
			const img = DataService.Data.EmitTemplates.image;
			const ownHtml = own ? MediaBuilder.FinishImg(run?.imageMode === "P"
				? Utils.FillTemplate(img.mode_P.visible, { label: `iStock-${own.id}` })
				: Utils.FillTemplate(img.mode_D.visible, { filename: Utils.FillTemplate(img.filename_rules.istock, { id: own.id }) }), own.url, own.id, run) : null;
			const m = ownHtml ? [ownHtml] : /<img\b[^>]*>/i.exec(PanelsBuilder.#tileSeg(panelSegs[i])) ?? (fallback ? [fallback] : null);
			const src = m ? (/\bsrc="([^"]*)"/i.exec(m[0])?.[1] ?? "") : "";
			const alt = m ? (/\balt="([^"]*)"/i.exec(m[0])?.[1] || lab(i)) : lab(i);
			let tile = Utils.FillTemplate(
				row.tile_open || "<div class=\"col-6\">\n<div class=\"phaseLink\" phase=\"{n}\">\n<h3>{label}</h3>",
				{ n: num, label: lab(i) });
			if (src) tile += "\n" + Utils.FillTemplate(
				row.tile_img || "<img class=\"phaseImg margB0\" src=\"{src}\" alt=\"{alt}\">",
				{ src, alt, n: num, label: lab(i) });
			tile += "\n" + (row.tile_close || "</div>\n</div>");
			tiles.push(tile);
		}
		const tilesRow = tiles.length
			? (row.tiles_open || "<div class=\"row phaseContainer noPhase margB2\">") + "\n"
				+ tiles.join("\n") + "\n" + (row.tiles_close || "</div>")
			: "";
		return { nav, tilesRow };
	};

	/**
	 * Builds the .phases navigation strip + phaseLink tile grid for the HPFUN
	 * [New tab] family specifically (see module HPFUN903 for an example) —
	 * this is a SEPARATE method from phaseNavTiles() below because this
	 * family's conventions differ in several specific ways:
	 *   - labels come from each panel's own FIRST heading (using only the
	 *     English half, before any ' | ' separator; falls back to a plain
	 *     "Phase N" string when a panel has no heading)
	 *   - tiles cover the CONTENT phases only (phase 2 through N — the
	 *     introduction panel, phase 1, does not get its own tile) and sit
	 *     INSIDE the intro panel itself (the caller appends the returned
	 *     tilesRows onto the end of segment 0)
	 *   - tiles chunk into multiple rows of `tiles_per_row` tiles each, once
	 *     the tile count exceeds `tiles_split_over` (e.g. 4 tiles fit on one
	 *     row, but 5 tiles split into a row of 3 plus a row of 2)
	 *   - a tile's `alt` attribute is the label text itself (rather than a
	 *     generic "Phase N" string); the tile's image comes from that
	 *     phase's own first content <img> src, falling back to any other
	 *     phase's first image if this one has none
	 *
	 * SCOPED by a registry row lookup (this module's series → its
	 * subject|template_phase group) — a module with no matching row (e.g.
	 * one whose panels don't cleanly map to real phases) returns
	 * { nav: "", tilesRows: "" }, so the caller's plain HPFUN form (built
	 * without any nav or tiles) stays completely unaffected.
	 *
	 * @param {string[]} panelSegs - the rendered HTML for each phase panel
	 * @param {Object} run - the conversion run context
	 * @returns {{nav: string, tilesRows: string}}
	 *
	 * Data: fundamentals_panels.new_tab_nav. Env FUNNAV_OFF disables this
	 * whole method (always returns the empty { nav: "", tilesRows: "" }).
	 */
	static newTabNav(panelSegs, run) {
		const cfg = DataService.Data.EmitTemplates.body_region.fundamentals_panels;
		const nt = cfg && cfg.new_tab_nav;
		const off = { nav: "", tilesRows: "" };
		if (!nt || nt.enabled === false || !run) return off;
		if (typeof process !== "undefined" && process.env && process.env.FUNNAV_OFF) return off;
		const n = (panelSegs || []).length;
		if (n < (nt.min_phases || 2)) return off;
		// Registry row lookup: this exact module's series override → its
		// subject|template_phase group (case-tolerant, with the phase value
		// normalised through skeleton.template_attr_map first).
		const subj = (run.moduleCode || "").match(/^[A-Za-z]+/)?.[0] || "";
		const rawPhase = run.resolvedRules?.template_phase ?? "";
		const phase = DataService.Data.EmitTemplates.skeleton?.template_attr_map?.[rawPhase] ?? rawPhase;
		const reg = nt.registry ?? {};
		let row = reg.series?.[run.moduleCode] ?? reg.groups?.[`${subj}|${phase}`];
		if (!row && reg.groups) {
			const lk = `${subj}|${phase}`.toLowerCase();
			const hit = Object.keys(reg.groups).find((k) => k.toLowerCase() === lk);
			if (hit) row = reg.groups[hit];
		}
		if (!row) return off;
		// labels: each panel's FIRST heading (tags stripped, English half before ' | ')
		const firstHeading = (html) => {
			const m = /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(html || "");
			if (!m) return "";
			const txt = m[1].replace(/<[^>]+>/g, "").trim();
			return txt.split(/\s*\|\s*/)[0].trim();
		};
		const labels = panelSegs.map((s, i) => {
			if (row.label_mode === "heading") {
				const h = firstHeading(s);
				if (h) return h;
			}
			return Utils.FillTemplate(nt.label_fallback || "Phase {n}", { n: String(i + 1) });
		});
		// the .phases nav — one entry per PANEL, intro included (gold ships all 7 on HPFUN903)
		const pc = cfg.phase_text || {};
		let nav = (pc.phases_nav_open || "<div class=\"phases\">") + "\n";
		for (let i = 0; i < n; i++)
			nav += Utils.FillTemplate(nt.phases_nav_item || "<div phase=\"{n}\">\n<p>{label}</p>\n</div>",
				{ n: String(i + 1), label: labels[i] }) + "\n";
		nav += (pc.phases_nav_close || "</div>");
		// the tile grid — CONTENT phases only (2..N), one tile per panel
		let fallbackImg = "";
		for (const s of panelSegs) { const fm = /<img\b[^>]*\bsrc="([^"]*)"/i.exec(PanelsBuilder.#tileSeg(s)); if (fm) { fallbackImg = fm[1]; break; } }
		const tiles = [];
		for (let i = 1; i < n; i++) {
			const num = String(i + 1);
			const m = /<img\b[^>]*\bsrc="([^"]*)"/i.exec(PanelsBuilder.#tileSeg(panelSegs[i]));
			const src = m ? m[1] : fallbackImg;
			let tile = Utils.FillTemplate(
				nt.tile_open || "<div class=\"col-md-3 col-6\">\n<div class=\"phaseLink\" phase=\"{n}\">\n<h3>{label}</h3>",
				{ n: num, label: labels[i] });
			if (src) tile += "\n" + Utils.FillTemplate(
				nt.tile_img || "<img src=\"{src}\" alt=\"{label}\" class=\"phaseImg\">",
				{ src, label: labels[i], n: num });
			tile += "\n" + (nt.tile_close || "</div>\n</div>");
			tiles.push(tile);
		}
		if (!tiles.length) return { nav, tilesRows: "" };
		const per = tiles.length > (nt.tiles_split_over ?? 4) ? (nt.tiles_per_row ?? 3) : tiles.length;
		const rows = [];
		for (let i = 0; i < tiles.length; i += per) {
			rows.push((nt.tiles_open || "<div class=\"row phaseContainer\">") + "\n"
				+ tiles.slice(i, i + per).join("\n") + "\n" + (nt.tiles_close || "</div>"));
		}
		return { nav, tilesRows: rows.join("\n") };
	};

	/**
	 * Builds the phaseLink picture-tile NAV row (plus the .phases navigation
	 * strip) that the human-built pages always pair with a Fundamentals
	 * overview page. Returns { nav, tilesRow } (both HTML strings), or a
	 * pair of empty strings when this feature is switched off, or when
	 * there are fewer than `min_phases` panels (a single phase doesn't need
	 * its own navigation).
	 *
	 * Self-scoping: only fundamentalsPanels() above calls this (i.e. only on
	 * a page already detected as using the Fundamentals template), keyed on
	 * that build's own set of phase panels. Tile labels are always the
	 * derivable "Phase N" string; each tile's image is an editorial choice
	 * that isn't written anywhere in the Writers Template, so it's hoisted
	 * from that phase segment's own first content <img src> instead — a
	 * phase with no image of its own simply gets a text-only (h3-only) tile.
	 *
	 * @param {string[]} panelSegs - the rendered HTML for each phase panel
	 * @returns {{nav: string, tilesRow: string}}
	 *
	 * Data: fundamentals_panels.phase_nav_tiles. Env PHASETILES_OFF disables
	 * this (always returns empty strings).
	 */
	static phaseNavTiles(panelSegs) {
		const cfg = DataService.Data.EmitTemplates.body_region.fundamentals_panels;
		const pnt = cfg && cfg.phase_nav_tiles;
		if (!pnt || pnt.enabled === false) return { nav: "", tilesRow: "" };
		if (typeof process !== "undefined" && process.env && process.env.PHASETILES_OFF) return { nav: "", tilesRow: "" };
		const n = (panelSegs || []).length;
		if (n < (pnt.min_phases || 2)) return { nav: "", tilesRow: "" };
		const pc = cfg.phase_text || {};
		let nav = (pc.phases_nav_open || "<div class=\"phases\">") + "\n";
		for (let i = 1; i <= n; i++)
			nav += Utils.FillTemplate(pc.phases_nav_item || "<div phase=\"{n}\">\n<p>Phase {n}</p>\n</div>", { n: String(i) }) + "\n";
		nav += (pc.phases_nav_close || "</div>");
		// The fallback tile image is the module's FIRST phase-content image, so
		// every tile ends up with SOME <img> node even when a particular phase
		// opens without its own image (which image belongs on which tile is an
		// editorial choice, not something written in the Writers Template). Only
		// when the WHOLE module has no images anywhere do tiles fall back to
		// text-only (h3-only).
		let fallbackImg = "";
		for (const s of panelSegs) { const fm = /<img\b[^>]*\bsrc="([^"]*)"/i.exec(PanelsBuilder.#tileSeg(s)); if (fm) { fallbackImg = fm[1]; break; } }
		let tiles = (pnt.tiles_open || "<div class=\"row phaseContainer\">") + "\n";
		for (let i = 0; i < n; i++) {
			const num = String(i + 1);
			const m = /<img\b[^>]*\bsrc="([^"]*)"/i.exec(PanelsBuilder.#tileSeg(panelSegs[i]));
			const src = m ? m[1] : fallbackImg;
			let tile = Utils.FillTemplate(pnt.tile_open || "<div class=\"col-md-3 col-6\">\n<div class=\"phaseLink\" phase=\"{n}\">\n<h3>Phase {n}</h3>", { n: num });
			if (src) tile += "\n" + Utils.FillTemplate(pnt.tile_img || "<img class=\"phaseImg\" src=\"{src}\" alt=\"Phase {n}\">", { src, n: num });
			tile += "\n" + (pnt.tile_close || "</div>\n</div>");
			tiles += tile + "\n";
		}
		tiles += (pnt.tiles_close || "</div>");
		return { nav, tilesRow: tiles };
	};

	/**
	 * Wraps an Inquiry-template page's body HTML into the tabbed scaffold
	 * used by that template family: a `div.crumbs` navigation bar (an
	 * "Introduction" crumb, plus one crumb per `[Tab N]` tag — with labels
	 * captured from each `[Tab N] <label>` list item), followed by
	 * `div.inquiryPanel` panels (an intro panel holding the content before
	 * the first `[Tab N]`, then one panel per opener tag). The sentinel
	 * marker is always consumed, whichever branch below handles it; the body
	 * is returned completely unchanged when no sentinel is found at all.
	 *
	 * This base [Tab N] form (the "BLL" family's convention) is just the
	 * DEFAULT — two OTHER writer conventions are handled by dedicated
	 * branches inside the method body, selected via the `cedMode` and
	 * `headingLabel` options:
	 *   - CED PAGE-SPLIT mode (cedMode): used by the "CED" subject family,
	 *     where the FIRST tab already IS the introduction (rather than a
	 *     separate lead-in before tab 1) — so the crumbs are UNIFIED (N
	 *     labels produce N crumbs total, with no separate "Introduction"
	 *     crumb), and there are N panels to match. Uses the page_split
	 *     config block's own crumb_item/panel_open templates (with the
	 *     first crumb/panel marked as "showing").
	 *   - HEADING-LABEL mode (headingLabel): used by the "TWHA"/"TWHK"
	 *     subject family, where the writer never labelled their `[Tab N]`
	 *     tags at all — instead, each panel's OWN first heading becomes its
	 *     crumb label automatically.
	 *
	 * @param {string} body - the page's already-rendered body HTML
	 * @param {Object} opts
	 * @param {boolean} opts.on - whether the base [Tab N] mode is active for
	 *   this page (decided by the caller)
	 * @param {string} [opts.sentinel] - the sentinel marker string
	 * @param {Object} [opts.labels] - captured crumb labels, keyed by tab
	 *   number, for the base [Tab N] mode
	 * @param {boolean} [opts.cedMode] - activates the CED page-split branch
	 * @param {string[]} [opts.cedLabels] - the crumb labels for CED mode
	 * @param {boolean} [opts.headingLabel] - activates the heading-label
	 *   branch
	 * @returns {string} the body HTML, now wrapped into the crumbs+panels
	 *   scaffold (or unchanged, if no sentinel was found)
	 *
	 * Data: body_region.inquiry_tabs.
	 */
	static inquiryPanels(body, { on, sentinel, labels, cedMode, cedLabels, headingLabel, sectionMode, sectionLabels, sideTabMode, sideTabFlavour,
		fallbackMode, fallbackLabels, fallbackList, fallbackIntroLabel, foldEmptyIntro } = {}) {
		const cfg = DataService.Data.EmitTemplates.body_region.inquiry_tabs;
		const sent = sentinel || (cfg && cfg.sentinel) || "<!--CV2_INQPANEL-->";
		if (!(on || cedMode || sectionMode || fallbackMode) || !cfg || cfg.enabled === false || !body.includes(sent)) return body.split(sent).join("");
		const segs = body.split(sent);
		const intro = segs[0].trim();
		const panelSegs = segs.slice(1).map((s) => s.trim());
		// THE INQUIRY-TEMPLATE FALLBACK SHELL (ContentConverter's inqFallbackMode; data
		// inquiry_tabs.template_fallback; env INQFALLBACK_OFF). The heading-label build with the labels
		// supplied per panel: the lead segment before the first opener is its own intro panel when it holds
		// real content (intro_min_chars of text, or a heading) and is folded into panel 1 otherwise; every
		// panel's crumb is the writer's list entry for that panel (the list is aligned with the panels, its
		// first entry the intro), else the opener's own label, else the panel's first heading (the English
		// part before ' | ', a leading "Lesson N:" stripped), else — for panel 1 only — the intro label.
		// A trailing segment with no text and no media (a `[Lesson content]` marker at the very end) is dropped.
		if (fallbackMode) {
			const ps = cfg.page_split || {};
			const fb = cfg.template_fallback || {};
			const textOf = (html) => String(html || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
			const hasMedia = (html) => /<(img|iframe|video|audio|table)\b/i.test(String(html || ""));
			// writers' notes and red flags in the lead segment are not content (TWHR907's DEV note before its
			// `[New side tab] Introduction` — the human's Introduction panel starts at that opener)
			const _eif = cfg.empty_intro_folds || {};
			const _notesNotContent = _eif.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[_eif.env || "INQEMPTYINTRO_OFF"]);
			const introBody = _notesNotContent ? String(intro || "").replace(/<p class="cv2-note"[^>]*>[\s\S]*?<\/p>/g, "") : String(intro || "");
			const hasIntro = !!intro && (textOf(introBody).length >= (fb.intro_min_chars ?? 40) || /<h[1-6]\b/i.test(introBody) || hasMedia(introBody));
			let allSegs = hasIntro ? [intro, ...panelSegs]
				: (intro && panelSegs.length ? [intro + "\n" + panelSegs[0], ...panelSegs.slice(1)] : panelSegs.slice());
			while (allSegs.length > 1 && !textOf(allSegs[allSegs.length - 1]) && !hasMedia(allSegs[allSegs.length - 1])) allSegs.pop();
			const n = allSegs.length;
			if (!n) return body.split(sent).join("");
			const prefixRe = new RegExp(fb.strip_label_prefix || "^\\s*lesson\\s*\\d+\\s*[:.\\-–—]?\\s*", "i");
			// the panel's first heading that is a TITLE — a lead-in label ending in a colon ("We are learning to:",
			// the menu-label form) or a "Lesson N" digit alone is skipped for the next heading
			const firstHeading = (html) => {
				for (const m of String(html || "").matchAll(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi)) {
					const txt = m[1].replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
					if (!txt || /[:：…]\s*$/.test(txt)) continue;
					const eng = txt.split(/\s*\|\s*/)[0].trim();
					let lab = eng.replace(prefixRe, "").trim() || eng;
					if (/^\d+[a-z]?$/i.test(lab)) continue;
					// an ALL-CAPS heading folds to sentence case (the title rule — the crumb reads "Hauora", not "HAUORA")
					if (lab === lab.toUpperCase() && /[A-Z]{3,}/.test(lab)) lab = lab.charAt(0) + lab.slice(1).toLowerCase();
					return lab;
				}
				return "";
			};
			const own = fallbackLabels || [];
			const list = fallbackList || [];
			const introLabel = fallbackIntroLabel || fb.intro_label || cfg.intro_label || "Introduction";
			const labelFor = (i) => {
				if (hasIntro && i === 0) return list[0] || introLabel;
				if (list[i]) return list[i];
				const k = hasIntro ? i - 1 : i;
				const o = k >= 0 ? (own[k] || "") : "";
				if (o && !/^(module\s+)?intro(duction)?$/i.test(o)) return o;
				if (i === 0 && !hasIntro && (!o || _notesNotContent)) return introLabel;   // the first opener IS the introduction (a bare opener, or an intro-worded one)
				return firstHeading(allSegs[i]) || o || (i === 0 ? introLabel : "");
			};
			const crumbs = [cfg.crumbs_open];
			for (let i = 0; i < n; i++)
				crumbs.push(Utils.FillTemplate(ps.crumb_item || cfg.crumb_item, {
					n: String(i + 1), label: labelFor(i), showing: i === 0 ? " class=\"showing\"" : "" }));
			crumbs.push(cfg.crumbs_close);
			const panels = [];
			for (let i = 0; i < n; i++)
				panels.push(Utils.FillTemplate(ps.panel_open || cfg.panel_open, { n: String(i + 1), showing: i === 0 ? " showing" : "" }) + "\n" + allSegs[i] + "\n" + cfg.panel_close);
			return crumbs.join("\n") + "\n" + panels.join("\n");
		}
		// SIDE-TAB mode (the FRFUN family's `[Side tab navigation] <label>` panels; see
		// ContentConverter's detection): N UNIFIED crumbs (the writer's own labels — the first IS the
		// Introduction, so no synthetic intro crumb) and N panels, the first of each `showing`, numbered
		// phase 1..N, built from the flavour's templates (inquiry_tabs.side_tab_nav.flavours — the
		// fundamentals flavour = the gold's `div.phases` + `div.fundamentalsPanel[phase]`). A non-empty
		// lead segment before the first tab is prepended to panel 1 (the CED allSegs rule), so nothing
		// the writer typed is lost.
		if (sideTabMode) {
			const st = cfg.side_tab_nav || {};
			const fl = (st.flavours || {})[sideTabFlavour || st.flavour || "fundamentals"] || {};
			const lab = labels || {};
			const n = panelSegs.length;
			if (!n) return body.split(sent).join("");
			const crumbs = [fl.crumbs_open || cfg.crumbs_open];
			for (let i = 0; i < n; i++)
				crumbs.push(Utils.FillTemplate(fl.crumb_item || cfg.crumb_item, {
					n: String(i + 1), label: lab[i + 1] || "", showing: i === 0 ? (fl.crumb_showing_attr ?? " class=\"showing\"") : "" }));
			crumbs.push(fl.crumbs_close || cfg.crumbs_close);
			const panels = [];
			for (let i = 0; i < n; i++) {
				const seg = (i === 0 && intro) ? intro + "\n" + panelSegs[0] : panelSegs[i];
				panels.push(Utils.FillTemplate(fl.panel_open || cfg.panel_open, { n: String(i + 1), showing: i === 0 ? (fl.panel_showing_class ?? " showing") : "" })
					+ "\n" + seg + "\n" + (fl.panel_close || cfg.panel_close));
			}
			return crumbs.join("\n") + "\n" + panels.join("\n");
		}
		// SECTION-NAV mode (the EXPlore "Navigation with N sections" dialect; see
		// PanelsBuilder.detectInquirySections): segment 0 — everything BEFORE the first sentinel (the
		// overview's learning-intention rows) — stays OUTSIDE the scaffold; then N+1 UNIFIED crumbs
		// (intro_label + the instruction's labels, the first `showing`) and N+1 panels (the first
		// `showing`), built with the page_split templates. The detector fires only when every label
		// found an opener, so the label and panel counts agree; a stray extra panel gets an empty crumb.
		// Data: inquiry_tabs.section_nav   Env toggle: SECTIONNAV_OFF (the detector never fires)
		if (sectionMode) {
			const ps = cfg.page_split || {};
			const labs = sectionLabels || [];
			const n = panelSegs.length;
			if (!n) return body.split(sent).join("");
			const crumbs = [cfg.crumbs_open];
			for (let i = 0; i < n; i++)
				crumbs.push(Utils.FillTemplate(ps.crumb_item || cfg.crumb_item, {
					n: String(i + 1), label: labs[i] || "", showing: i === 0 ? " class=\"showing\"" : "" }));
			crumbs.push(cfg.crumbs_close);
			const panels = [];
			for (let i = 0; i < n; i++)
				panels.push(Utils.FillTemplate(ps.panel_open || cfg.panel_open, { n: String(i + 1), showing: i === 0 ? " showing" : "" }) + "\n" + panelSegs[i] + "\n" + cfg.panel_close);
			return (intro ? intro + "\n" : "") + crumbs.join("\n") + "\n" + panels.join("\n");
		}
		// HEADING-LABEL mode (the "TWHA"/"TWHK" subject family): builds N UNIFIED
		// panels (rel="1".."N", the first one marked "showing"); crumb 1 is always
		// the fixed label "Introduction", and crumbs 2..N are each taken from that
		// panel's own FIRST heading (using only the English part, before any
		// ' | ' separator). Any body content that appeared BEFORE the first
		// `[Tab N]` tag (segs[0] — usually empty, since the overview content is
		// normally routed to the menu instead) gets merged into panel 1, so
		// nothing written by the author is ever lost.
		if (headingLabel) {
			const ps = cfg.page_split || {};
			const hl = cfg.heading_label || {};
			const allSegs = panelSegs.length
				? [(intro ? intro + "\n" : "") + panelSegs[0], ...panelSegs.slice(1)]
				: (intro ? [intro] : []);
			const nPanels = allSegs.length;
			const firstHeading = (html) => {
				const m = /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(html || "");
				if (!m) return "";
				const txt = m[1].replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").trim();
				return txt.split(/\s*\|\s*/)[0].trim();   // English part before ' | '
			};
			const crumbs = [cfg.crumbs_open];
			for (let i = 0; i < nPanels; i++) {
				const label = i === 0 ? (hl.intro_label || cfg.intro_label || "Introduction") : firstHeading(allSegs[i]);
				crumbs.push(Utils.FillTemplate(ps.crumb_item || cfg.crumb_item, {
					n: String(i + 1), label, showing: i === 0 ? " class=\"showing\"" : "" }));
			}
			crumbs.push(cfg.crumbs_close);
			const panels = [];
			for (let i = 0; i < nPanels; i++)
				panels.push(Utils.FillTemplate(ps.panel_open || cfg.panel_open, { n: String(i + 1), showing: i === 0 ? " showing" : "" }) + "\n" + allSegs[i] + "\n" + cfg.panel_close);
			return crumbs.join("\n") + "\n" + panels.join("\n");
		}
		// CED PAGE-SPLIT mode (the "CED" subject family): N unified crumbs + N
		// panels, since the first tab already IS the introduction.
		if (cedMode) {
			const ps = cfg.page_split || {};
			const clab = cedLabels || [];
			// When there is NO leading content before the first `[page N]` tag (the
			// CONSUMED-list variant of this family — e.g. module CEDO102, where the
			// very first `[page N]` tag directly opens the "Introduction" panel),
			// segs[0] is empty, so the panels are simply the sentinel-split segments
			// 1:1 (e.g. 6 panels, not 7). When there IS leading introduction content
			// (the ORPHAN variant of this family — e.g. module CEDK101), that
			// content becomes the first panel instead — `allSegs` ends up as
			// [intro, ...panelSegs], the same result as the simpler
			// `panelSegs.length + 1` calculation this replaced.
			const allSegs = intro === "" ? panelSegs : [intro, ...panelSegs];
			const nPanels = allSegs.length;
			const crumbs = [cfg.crumbs_open];
			for (let i = 0; i < nPanels; i++)
				crumbs.push(Utils.FillTemplate(ps.crumb_item, {
					n: String(i + 1), label: clab[i] || "", showing: i === 0 ? " class=\"showing\"" : "" }));
			crumbs.push(cfg.crumbs_close);
			const panels = [];
			for (let i = 0; i < nPanels; i++)
				panels.push(Utils.FillTemplate(ps.panel_open, { n: String(i + 1), showing: i === 0 ? " showing" : "" }) + "\n" + allSegs[i] + "\n" + cfg.panel_close);
			return crumbs.join("\n") + "\n" + panels.join("\n");
		}
		const lab = labels || {};
		// An EMPTY lead segment (no text, no media — writers' notes and red flags are not content: the
		// writer's first opener IS the introduction — CEDK102 / CEDR204 / TWHA902's `[TAB 1]` at the very start,
		// TWHR907's `[New side tab] Introduction` after a DEV note) is not a panel: it folds into the first opener's
		// panel, which takes crumb 1 (the list's label for index 1, else intro_label) and the panels run 1..N, as
		// the human's do; a lead segment with content keeps the synthetic intro panel. An empty
		// crumb takes its panel's first title heading (the heading-label rule; heading_fallback).
		// Data inquiry_tabs.empty_intro_folds; env INQEMPTYINTRO_OFF.
		const eif = cfg.empty_intro_folds || {};
		const _foldOn = foldEmptyIntro !== false && eif.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[eif.env || "INQEMPTYINTRO_OFF"]);
		const _stripNotes = (html) => String(html || "").replace(/<p class="cv2-note"[^>]*>[\s\S]*?<\/p>/g, "");
		const _introEmpty = !_stripNotes(intro).replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").trim()
			&& !/<(img|iframe|video|audio|table)\b/i.test(String(intro || ""));
		const _firstTitle = (html) => {
			if (eif.heading_fallback === false) return "";
			for (const m of String(html || "").matchAll(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi)) {
				const txt = m[1].replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
				if (!txt || /[:：…]\s*$/.test(txt) || /^\d+[a-z]?$/i.test(txt)) continue;
				return txt.split(/\s*\|\s*/)[0].trim();
			}
			return "";
		};
		if (_foldOn && _introEmpty && panelSegs.length) {
			const ps = cfg.page_split || {};
			const segs2 = intro ? [intro + "\n" + panelSegs[0], ...panelSegs.slice(1)] : panelSegs.slice();
			const crumbs = [cfg.crumbs_open];
			for (let i = 0; i < segs2.length; i++)
				crumbs.push(Utils.FillTemplate(ps.crumb_item || cfg.crumb_item, {
					n: String(i + 1), label: lab[i + 1] || (i === 0 ? (cfg.intro_label || "Introduction") : _firstTitle(segs2[i])), showing: i === 0 ? " class=\"showing\"" : "" }));
			crumbs.push(cfg.crumbs_close);
			const panels = [];
			for (let i = 0; i < segs2.length; i++)
				panels.push(Utils.FillTemplate(ps.panel_open || cfg.panel_open, { n: String(i + 1), showing: i === 0 ? " showing" : "" }) + "\n" + segs2[i] + "\n" + cfg.panel_close);
			return crumbs.join("\n") + "\n" + panels.join("\n");
		}
		const crumbs = [cfg.crumbs_open, Utils.FillTemplate(cfg.crumb_intro, { label: cfg.intro_label || "Introduction" })];
		// a list that opens with its own introduction entry names the intro panel there, so the panels read it from the second
		// entry on (inquiry_tabs.intro_list_entry; env INQLISTINTRO_OFF)
		const ile = cfg.intro_list_entry || {};
		const _listMax = Math.max(0, ...Object.keys(lab).filter((k) => /^\d+$/.test(k)).map(Number));
		const _off = (ile.enabled !== false && ile.pattern && !(typeof process !== "undefined" && process.env && process.env[ile.env || "INQLISTINTRO_OFF"])
			&& lab[1] && new RegExp(ile.pattern, "i").test(String(lab[1]).replace(/\*/g, "").trim()) && _listMax === panelSegs.length + 1) ? 1 : 0;
		for (let i = 0; i < panelSegs.length; i++)
			crumbs.push(Utils.FillTemplate(cfg.crumb_item, { n: String(i + 1), label: lab[i + 1 + _off] || (_foldOn ? _firstTitle(panelSegs[i]) : "") }));   // an empty crumb takes its panel's first title heading
		crumbs.push(cfg.crumbs_close);
		const panels = [cfg.panel_intro_open + "\n" + intro + "\n" + cfg.panel_close];
		for (let i = 0; i < panelSegs.length; i++)
			panels.push(Utils.FillTemplate(cfg.panel_open, { n: String(i + 1) }) + "\n" + panelSegs[i] + "\n" + cfg.panel_close);
		return crumbs.join("\n") + "\n" + panels.join("\n");
	};

	/**
	 * Detects the CED [page N]-SPLIT inquiry sub-family (the ORPHAN
	 * crumb-list variant — see #inquiryPanels' cedMode above) and captures
	 * its crumb labels, ahead of time, before the body is even rendered.
	 *
	 * Scans the FULL page item stream — not just the body content — because
	 * the labelled `[Tab N]` crumb-list can land in EITHER the MENU
	 * partition (e.g. module CEDK101) or the BODY partition (e.g. module
	 * CEDT404) depending on the module, so this method runs on `page.items`
	 * (the whole, un-partitioned item stream) rather than the post-partition
	 * body items used elsewhere.
	 *
	 * FIRES only when ALL of these conservative conditions hold (chosen to
	 * avoid ever mis-detecting an ordinary [Tab N] widget as this family):
	 *   - a PURE labelled `[Tab N]` crumb-list: a consecutive run of at
	 *     least 3 items that EQUALS the module's total `[Tab N]` count, with
	 *     every single entry labelled and ZERO empty openers (this rules out
	 *     the BLL family's [Tab N] tags, which are often left unlabelled,
	 *     and any stray widget-owned `[Tab N]` tag)
	 *   - at least 2 `[page N]` PAGE_BOUNDARY opener tags appearing directly
	 *     in the item stream (a single-file module keeps these in-stream;
	 *     every genuine `[tabs]`-widget module has ZERO in-stream `[page N]`
	 *     tags, so this excludes them automatically)
	 *   - the panel count (openers + 1) matches the crumb count (labels) —
	 *     i.e. the structure lines up cleanly
	 *
	 * On a match, this FLAGS each crumb-list item `_inquiryCrumb` (both the
	 * menu builder and the body-rendering loop then skip over these items,
	 * since their content becomes the crumb labels instead) and returns the
	 * labels in document order. Otherwise returns { on: false, labels: [] }.
	 *
	 * @param {Object} page - the page being built (reads page.items, the
	 *   full un-partitioned item stream)
	 * @param {Object} tpl - the Emit_Templates data object
	 * @returns {{on: boolean, labels: string[], suppressBundles?: Set}}
	 *
	 * Env CEDPAGE_OFF disables this whole detector.
	 */
	static detectInquiryCed(page, tpl) {
		const cfg = tpl?.body_region?.inquiry_tabs?.page_split;
		if (!cfg || cfg.enabled === false) return { on: false, labels: [] };
		if (typeof process !== "undefined" && process.env && process.env.CEDPAGE_OFF) return { on: false, labels: [] };
		const items = page.items || [];
		const isTabItem = (it) => it.type === "tag"
			&& (/^\s*tab\s*\d/i.test(String(it.text || "")) || /\btab\b/i.test(it.parse?.primary?.tag || ""));
		const isPageOpener = (it) => it.type === "tag"
			&& it.parse?.primary?.directive === "PAGE_BOUNDARY" && it.parse?.primary?.tag === "page";
		// the crumb-list = the longest consecutive run of `[Tab N]` items (≤1 non-tab gap
		// tolerated for an intervening [Module Introduction]/instruction line).
		let totalTabs = 0, emptyTabs = 0, run = [], best = [], gap = 0;
		for (const it of items) {
			if (isTabItem(it)) {
				totalTabs++;
				const label = (it.blackAfter || "").replace(/\*/g, "").trim();
				if (!label) emptyTabs++;
				run.push({ it, label });
				gap = 0;
				if (run.length > best.length) best = run.slice();
			} else { gap++; if (gap > 1) run = []; }
		}
		const pageOpeners = items.filter(isPageOpener).length;
		const pure = best.length >= 3 && best.length === totalTabs
			&& emptyTabs === 0 && best.every((r) => r.label);
		// A SECOND variant of this same family also exists: the `[Tab N]`
		// crumb-list can be CONSUMED by a `[tabs]` widget bundle instead of
		// sitting as its own free-standing item run, with the first `[page N]`
		// tag opening the first ("Introduction") panel directly — so in this
		// variant, panel count == opener count == label count, with NO separate
		// pre-page introduction segment (e.g. module CEDO102: 6 labels / 6
		// `[page N]` tags / 6 panels, all equal). The check above only accepts
		// the ORPHAN-list variant, where (openers + 1) == labels; this ALSO
		// accepts the openers == labels alignment, behind
		// page_split.consumed_crumb_list (env CEDCONSUMED_OFF) — and, when the
		// crumb-list turns out to have been consumed by a widget bundle, records
		// that bundle's index so the body-rendering loop SUPPRESSES it (its
		// labels already became the crumbs, so it must not ALSO render as a
		// widget). The strict "pure crumb-list" check plus the "at least 2
		// `[page N]` tags" check above are both still required, so a module whose
		// opener count doesn't match its label count, and every genuine
		// `[tabs]`-widget module (which has no in-stream `[page N]` tags at
		// all), correctly never fires this detector.
		const consumedOn = cfg.consumed_crumb_list !== false
			&& !(typeof process !== "undefined" && process.env && process.env.CEDCONSUMED_OFF);
		const aligned = (pageOpeners + 1) === best.length
			|| (consumedOn && pageOpeners === best.length);
		const on = pure && pageOpeners >= 2 && aligned;
		if (!on) return { on: false, labels: [] };
		const labels = [];
		const suppressBundles = new Set();
		for (const r of best) {
			r.it._inquiryCrumb = true;
			labels.push(r.label);
			if (consumedOn && r.it.consumedBy !== undefined) suppressBundles.add(r.it.consumedBy);
		}
		return { on: true, labels, suppressBundles };
	};

	/**
	 * THE EXPlore "NAVIGATION WITH N SECTIONS" INQUIRY DIALECT (EXPFUN02–05; KB 06 §3.4). The writer declares the whole
	 * crumb trail in ONE instruction — `[Side Navigation with 6 sections: Learner, Communicator, Scientist,
	 * Social Scientist, Mathematician and Innovator]` (or `[Tab Navigation with …]`) — and then opens each
	 * section with `[section N] Label` (a `shape n` SUBTAG once normalised, the label in blackAfter), with a
	 * `TAB NAV N: Label` line (a red instruction run or a plain black run; the first one — `TAB NAV: Intro`,
	 * `TAB NAV 1: Introduction` — opens the INTRO panel) or, on EXPFUN02, simply with a top-level [H1] / [H2]
	 * heading that names the label ("Think like a scientist"). The human builds N+1 unified crumbs («Intro» +
	 * the list, the first `showing`) and N+1 `div.inquiryPanel`s (the first `showing`) inside div#body.
	 *
	 * Scans the WHOLE item stream: finds the instruction, parses the labels (split on commas and "and"), then
	 * walks the items after it matching each expected label IN ORDER to the next opener; fires only when every
	 * label found one (a conservative all-or-nothing test — no partial scaffold). Flags for the body loop in
	 * ContentConverter: `_inqSection` = the panel ordinal (0 = intro) on every opener (a sentinel is pushed
	 * there), `_inqSectionConsume` on the instruction and on the tag / line openers (they render nothing); a
	 * heading opener keeps rendering as the panel's first heading. With no explicit intro opener before the
	 * first section opener, the instruction item itself opens the intro panel. Returns the crumb labels
	 * (intro_label first) for inquiryPanels' sectionMode.
	 *
	 * Data: body_region.inquiry_tabs.section_nav   Env toggle: SECTIONNAV_OFF
	 */
	static detectInquirySections(page, tpl) {
		const off = { on: false, labels: [] };
		const cfg = tpl?.body_region?.inquiry_tabs?.section_nav;
		if (!cfg || cfg.enabled === false) return off;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "SECTIONNAV_OFF"]) return off;
		const items = page.items || [];
		const txt = (it) => `${it.text || ""} ${it.blackAfter || ""}`.replace(/\*/g, "").replace(/\s+/g, " ").trim();
		const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9āēīōū]+/g, " ").trim();
		const RX_INSTR = /\b(?:side|tab)\s*navigation\s*with\s*(\d+)\s*sections?\s*:\s*([^\]]+)/i;
		let instrIx = -1, labels = [];
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (it.type !== "tag" && it.type !== "black") continue;
			const m = RX_INSTR.exec(txt(it));
			if (!m) continue;
			labels = m[2].split(/\s*,\s*|\s+and\s+/i).map((x) => x.replace(/[\].\s]+$/g, "").trim()).filter(Boolean);
			instrIx = i;
			break;
		}
		if (instrIx < 0 || labels.length < (cfg.min_sections ?? 3)) return off;
		const introWords = new Set((cfg.intro_words || ["intro", "introduction"]).map(norm));
		const hTags = new Set((cfg.heading_openers || ["h1", "h2"]).map((t) => String(t).toLowerCase()));
		const RX_SECTION = /^\s*\[\s*section\s*\d*\s*\]/i;
		const RX_TABNAV = /^\s*(?:\u2705\s*)?tab\s*nav\s*(\d*)\s*:\s*(.*)$/i;
		const openers = [];   // { it, k, consume }
		let next = 0, introIx = -1;
		for (let i = instrIx + 1; i < items.length && next < labels.length; i++) {
			const it = items[i];
			if (it.type !== "tag" && it.type !== "black") continue;
			if (it.consumedBy !== undefined) continue;
			if (it.type === "black") {
				// A black run reaches the body loop MERGED — consecutive black lines joined into one item
				// ("Be a Learner\nBe a Communicator\n…\nTAB NAV 1: Learner" on EXPFUN03) — so an opener typed in
				// black is matched LINE by line and recorded with its line index; ContentConverter's pre-pass
				// then cuts the item at that line into black(before) + a non-black marker + black(after).
				const lines = String(it.text || "").split(/\n/);
				for (let li = 0; li < lines.length && next < labels.length; li++) {
					const m = RX_TABNAV.exec(lines[li].replace(/\*/g, "").trim());
					if (!m) continue;
					if (!openers.length && introWords.has(norm(m[2]))) { introIx = i; openers.push({ it, k: 0, consume: true, line: li }); continue; }
					openers.push({ it, k: next + 1, consume: true, line: li }); next++;
				}
				continue;
			}
			const t = txt(it);
			if (RX_SECTION.test(String(it.text || ""))) {
				openers.push({ it, k: next + 1, consume: true }); next++; continue;
			}
			const m = RX_TABNAV.exec(t);
			if (m) {
				if (!openers.length && introWords.has(norm(m[2]))) { introIx = i; openers.push({ it, k: 0, consume: true }); continue; }
				openers.push({ it, k: next + 1, consume: true }); next++; continue;
			}
			const ptag = String(it.parse?.primary?.tag || "").toLowerCase();
			const want = norm(labels[next]);
			if (it.type === "tag" && hTags.has(ptag) && want && norm(t).includes(want)) {
				openers.push({ it, k: next + 1, consume: false }); next++; continue;
			}
		}
		if (next < labels.length) return off;
		const instr = items[instrIx];
		instr._inqSectionInstr = true;
		instr._inqSectionConsume = true;
		if (introIx < 0) instr._inqSection = 0;   // no explicit intro opener: the instruction opens the intro panel
		for (const o of openers) {
			if (o.line !== undefined) {   // a black-run opener: flagged by LINE for the pre-pass cut
				if (!o.it._inqSectionLines) o.it._inqSectionLines = [];
				o.it._inqSectionLines.push({ line: o.line, k: o.k });
				continue;
			}
			o.it._inqSection = o.k;
			if (o.consume) o.it._inqSectionConsume = true;
		}
		return { on: true, labels: [cfg.intro_label || "Intro", ...labels] };
	};
	/**
	 * THE PANEL'S FIRST OWN HEADING IS h2. A post-pass on the finished body (after
	 * inquiryPanels, so both panel kinds exist): for every div.inquiryPanel / div.fundamentalsPanel
	 * (never the introduction panel) the first heading that sits in the panel's OWN column — not
	 * inside an activity / alert / supervisor / widget box (box_class_match on any div between the
	 * panel and the heading) — is rewritten to <h{level}>. Inquiry panels everywhere except the
	 * inquiry_exclude_code_prefixes; fundamentals panels only for the fundamentals_code_prefixes
	 * (the human build's own family convention — HPFUN / ARFUN / SCFUN / MXFUN open at h2, ENFUN / SSFUN /
	 * CHFUN / XFUN at h3). Data fundamentals_panels.first_heading_level; env PANELH2_OFF.
	 */
	static panelTitleLevelPostpass(html, run) {
		// the transient data-wdp marker (a writer's digit on a heading, set by ContentConverter) never reaches the output
		const _wdpRe = /\s+data-wdp="\d"/g;
		return /\sdata-wdp="/.test(String(html ?? "")) ? PanelsBuilder.#panelTitleLevel(html, run).replace(_wdpRe, "") : PanelsBuilder.#panelTitleLevel(html, run);
	}
	static #panelTitleLevel(html, run) {
		const cfg = DataService.Data.EmitTemplates.body_region?.fundamentals_panels?.first_heading_level;
		if (!cfg || cfg.enabled === false) return html;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "PANELH2_OFF"]) return html;
		// A WRITER'S [H3] THAT OPENS AN INQUIRY PANEL (first_heading_level.writer_digit_keep; env PANELWH3_OFF): the heading keeps
		// the writer's level (keep_level) instead of becoming the panel's title, and the panel's own crumb label — when it is
		// other words than the heading's — is set above it as the title (label_heading), at the top of the panel's first column
		const wdk = cfg.writer_digit_keep;
		const wdkOn = !!wdk && wdk.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[wdk.env || "PANELWH3_OFF"]);
		const crumbLabel = {};
		if (wdkOn && wdk.label_heading !== false && !(typeof process !== "undefined" && process.env && process.env[wdk.label_env || "PANELWH3LABEL_OFF"])) {
			const cre = /<div\s+crumb="(\d+)"[^>]*>\s*<p>([\s\S]*?)<\/p>/g; let cm;
			while ((cm = cre.exec(html))) crumbLabel[cm[1]] = cm[2].trim();
		}
		const foldTxt = (s) => String(s ?? "").replace(/<[^>]+>/g, "").replace(/&[a-z#0-9]+;/gi, " ").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
		const code = String(run?.moduleCode ?? "");
		const inqOn = cfg.inquiry_enabled !== false && !(cfg.inquiry_exclude_code_prefixes ?? []).some((p) => code.startsWith(p));
		// A family whose panels are TILE / LEVEL pages (ContentConverter's
		// tile-pages / level-pages pre-pass set run._levelMenu) may be listed under
		// `level_dialect_code_prefixes` instead — the promotion then rides the dialect
		// (TILEPAGE_OFF / LEVELPAGE_OFF switch it off with the panels), and a panel the
		// family got some OTHER way (the "Phase N" path) is left alone.
		const funOn = (cfg.fundamentals_code_prefixes ?? []).some((p) => code.startsWith(p))
			|| (!!run?._levelMenu && (cfg.level_dialect_code_prefixes ?? []).some((p) => code.startsWith(p)));
		if (!inqOn && !funOn) return html;
		const lvl = Number(cfg.level ?? 2);
		const skipRe = new RegExp(cfg.skip_panel_class_match || "introduction");
		const boxRe = new RegExp(cfg.box_class_match || "^(?:activity|alert)$");
		const tagRe = /<(\/?)(div|h[1-6])\b([^>]*)>/g;
		const classOf = (attrs) => { const m = /class="([^"]*)"/.exec(attrs); return m ? m[1].split(/\s+/).filter(Boolean) : []; };
		let out = "", last = 0, changed = 0, m;
		// walk every tag once; a panel open starts a scan for its first own heading
		const stack = [];   // { panel: bool, boxed: bool, cls }
		let want = null;    // the open panel awaiting its first heading: { depth, boxes }
		while ((m = tagRe.exec(html))) {
			const closing = m[1] === "/", tag = m[2];
			if (tag === "div") {
				if (!closing) {
					const cls = classOf(m[3]);
					const isPanel = (cls.includes("inquiryPanel") && inqOn) || (cls.includes("fundamentalsPanel") && funOn && !cls.some((c) => skipRe.test(c)));
					const boxed = cls.some((c) => boxRe.test(c));
					stack.push({ panel: isPanel, boxed });
					if (isPanel) want = { depth: stack.length, boxes: 0, inq: cls.includes("inquiryPanel"), rel: (/\brel="(\d+)"/.exec(m[3]) || [])[1] || null, colEnd: -1 };
					else if (want && boxed) want.boxes++;
					else if (want && want.colEnd < 0 && !want.boxes && cls.some((c) => /^col-/.test(c))) want.colEnd = m.index + m[0].length;
				} else {
					const fr = stack.pop();
					if (want && fr) {
						if (fr.panel && stack.length < want.depth) want = null;
						else if (fr.boxed && stack.length >= want.depth) want.boxes--;
					}
				}
				continue;
			}
			if (closing || !want || want.boxes > 0) continue;
			// the panel's first own heading
			const cur = Number(tag[1]);
			const inqPanel = want.inq, panelRel = want.rel, colEnd = want.colEnd;
			want = null;
			// a writer's [H3] opening an inquiry panel keeps its level; the panel's crumb label (other words) goes above it
			const wdp = /\sdata-wdp="(\d)"/.exec(m[3]);
			if (wdkOn && inqPanel && wdp && (wdk.digits ?? [3]).map(Number).includes(Number(wdp[1]))) {
				const keep = Number(wdk.keep_level ?? 3);
				const closeK = `</${tag}>`, ck = html.indexOf(closeK, m.index + m[0].length);
				if (ck < 0) continue;
				const inner = html.slice(m.index + m[0].length, ck);
				const label = panelRel ? crumbLabel[panelRel] : null;
				const addLabel = !!label && !(wdk.skip_first_panel !== false && String(panelRel) === "1") && foldTxt(label) && foldTxt(label) !== foldTxt(inner) && colEnd >= last;
				const head = `<h${keep}${m[3]}>` + inner + `</h${keep}>`;
				if (!addLabel && cur === keep) continue;
				const lab = addLabel ? Utils.FillTemplate(wdk.label_form || "\n<h{level}>{label}</h{level}>", { level: String(lvl), label }) : "";
				out += addLabel ? html.slice(last, colEnd) + lab + html.slice(colEnd, m.index) + head : html.slice(last, m.index) + head;
				last = ck + closeK.length; changed++;
				tagRe.lastIndex = Math.max(tagRe.lastIndex, last);
				continue;
			}
			// a writer's [H3] opening a Fundamentals panel keeps its level (first_heading_level.writer_h3_fundamentals; env PANELFH3_OFF)
			const wf3 = cfg.writer_h3_fundamentals;
			if (wf3 && wf3.enabled !== false && !inqPanel && wdp && (wf3.digits ?? [3]).map(Number).includes(Number(wdp[1]))
				&& !(typeof process !== "undefined" && process.env && process.env[wf3.env])) {
				const keep = Number(wf3.keep_level ?? 3), closeF = `</${tag}>`, cf = html.indexOf(closeF, m.index + m[0].length);
				if (cf < 0 || cur === keep) continue;
				out += html.slice(last, m.index) + `<h${keep}${m[3]}>` + html.slice(m.index + m[0].length, cf) + `</h${keep}>`;
				last = cf + closeF.length; changed++;
				tagRe.lastIndex = Math.max(tagRe.lastIndex, last);
				continue;
			}
			if (cur === lvl) continue;
			// a writer's level-3 heading (level 4 here) goes to level 3 under the panel's label, not 2 (first_heading_level.writer_h3; env PANELH3_OFF)
			const w3 = cfg.writer_h3;
			const to = w3 && w3.enabled !== false && cur === (w3.from ?? 4) && (inqPanel || w3.inquiry_only === false) && !(typeof process !== "undefined" && process.env && process.env[w3.env ?? "PANELH3_OFF"]) ? (w3.to ?? 3) : lvl;
			const closeTag = `</${tag}>`;
			const c = html.indexOf(closeTag, m.index + m[0].length);
			if (c < 0) continue;
			out += html.slice(last, m.index) + `<h${to}${m[3]}>` + html.slice(m.index + m[0].length, c) + `</h${to}>`;
			last = c + closeTag.length; changed++;
			tagRe.lastIndex = Math.max(tagRe.lastIndex, last);
		}
		if (!changed) return html;
		out += html.slice(last);
		if (run) run.AddNote("info", "PanelsBuilder", `${changed} panel title heading(s) set to h${lvl} (first_heading_level).`);
		return out;
	};
}

// Node export hook; browsers ignore it.
if (typeof module !== "undefined") module.exports = { PanelsBuilder };
