/**
 * PageAssembler.js
 * ===========================================================================
 * WHAT THIS FILE DOES:
 * This is pipeline stage [8], the LAST stage of converting a single module —
 * the orchestrator that calls every earlier pipeline stage in the right order
 * and glues their results together into the finished output files. One
 * module (the lesson sequence built from one Writers Template .docx — the
 * source document where writers wrap content in [bracketed tags] like [H2] or
 * [Activity] — plus its companion Media List .docx) becomes one or more HTML
 * "pages" (a page is one HTML output file, either a single lesson or the
 * module overview, named {CODE}-00.html, {CODE}-01.html, … in document
 * order) plus one interactives hand-off text file. The pipeline this file
 * drives:
 *   item stream → pages → interactive bundles → converted content
 *   → acknowledgements → skeleton-wrapped HTML pages → manifest.
 * See AssembleModule's own doc comment below for the numbered, stage-by-stage
 * breakdown.
 *
 * THE KEY IDEA:
 * Everything in this file reads from, and writes onto, ONE shared object: the
 * ConversionRun (parameter name `run` throughout the codebase) — a single
 * mutable scratchpad object created fresh for each conversion job that data
 * accumulates onto as the pipeline runs (the module code, the extracted
 * pages, interactive widgets, output files, and human-readable diagnostic
 * notes added via run.AddNote so nothing is silently guessed or dropped). By
 * the time AssembleModule returns, run.pages, run.interactives, and
 * run.outputs together hold the complete result of converting this module.
 *
 * OUTPUT NAMING:
 * {code}_{lesson}_{part}.html from each page's lesson label, or the dash
 * form {CODE}-00.html, -01.html, … in document order (legacy_page_file;
 * see PageFileNames; data: Emit_Templates.output_naming). The interactives
 * manifest is {CODE}_interactives.txt.
 *
 * ACKS PLACEMENT (policy, locked):
 * The acknowledgements block goes on the FIRST page only, after #footer.
 * ===========================================================================
 */

class PageAssembler {

	/**
	 * THE ONE SOURCE OF TRUTH for page output filenames, shared by the emit loop
	 * below AND the choice-page tile hrefs (ContentConverter.#choicePageTiles). The
	 * library convention the developer imports against is `{code}_{lesson}_{part}.html`
	 * (SCCH302_0_0.html); every page already carries exactly that number as its
	 * lessonLabel ("0.0" overview, "N.0" lesson, "N.M" sub-page, dotted writer
	 * lessons verbatim), so the filename is the label with "." → "_". The alternative
	 * dash form `{code}-{NN}.html` is kept as legacy_page_file; env PAGENAME_OFF
	 * (or a page_file template without {page}) selects it. A label collision (two
	 * pages resolving the same name — rare, since the splitter derives distinct
	 * labels) is disambiguated deterministically with
	 * a trailing _2/_3 … and reported as a run note, so two pages can NEVER
	 * silently overwrite each other.
	 * Data: Emit_Templates.output_naming (page_file/{page} + legacy_page_file).
	 */
	static PageFileNames(run) {
		if (run._pageFileNames) return run._pageFileNames;
		const naming = DataService.Data.EmitTemplates.output_naming;
		const code = run.moduleCode ?? "MODULE";
		const legacy = (typeof process !== "undefined" && process.env && process.env.PAGENAME_OFF)
			|| !String(naming.page_file ?? "").includes("{page}");
		const used = new Set();
		run._pageFileNames = (run.pages ?? []).map((p, i) => {
			if (legacy) {
				return Utils.FillTemplate(naming.legacy_page_file ?? naming.page_file,
					{ code, NN: Utils.Pad2(i) });
			}
			const label = String(p.lessonLabel ?? (p.isOverview ? "0.0" : `${i}.0`))
				.replace(/[^\d.]/g, "") || String(i);
			let page = label.replace(/\./g, "_");
			if (used.has(page)) {
				let n = 2;
				while (used.has(`${page}_${n}`)) n++;
				page = `${page}_${n}`;
				run.AddNote("warn", "PageAssembler",
					`Two pages resolved the same lesson label "${label}" — the later file is disambiguated as _${n}; check the writer's lesson numbering.`);
			}
			used.add(page);
			return Utils.FillTemplate(naming.page_file, { code, page });
		});
		return run._pageFileNames;
	};

	/**
	 * THE WRITER'S RED-BRACKET JOURNAL SENTENCE IS LEARNER TEXT, NOT AN [Activity] OPENER.
	 * `[Go to your learning journal and complete activity 2B]` (the AGH family) parses with the activity tag and its id,
	 * so read as a tag it would open a box numbered 2B, strip the ids into a garbled Writers Note ("…complete and" — a
	 * KB constraint-1 breach) and leave the box EMPTY or let it swallow the next section (AGH1002 2.0 'Soil Structure').
	 * The gold renders the sentence as the learner's instruction inside its own activity box. Here — once, before the
	 * split, the scanner and the converter read the stream — a tag item whose ONLY tag is the activity tag and whose
	 * bracket is a journal SENTENCE (the data patterns, min_words..max_words) becomes a native black item holding
	 * the writer's words, brackets stripped (a trailing '}' typo too); ContentConverter's #journalInstructionBox
	 * then gives it its box. Data activity_wrapper.journal_instruction_box.bracket_sentence; env JOURNALINSTR_OFF.
	 */
	/**
	 * THE OVERVIEW TYPED IN A ONE-CELL TABLE IS THE OVERVIEW MENU. A writer may put the whole overview — Learning Intentions,
	 * How will I know, then each tab under a «[tab]» tag — in one 1 x 1 table whose cell opens with the red «[Overview]» tag.
	 * Left as a table, the menu reads one flat run (one tab, every heading an h5). Before the page split the table is replaced
	 * by the items of its cell's paragraphs, with the marker, its writer hint and the «[tab]» markers taken out of the red
	 * spans; the run remembers the form so the menu lays pane 1 out as the form's own two columns.
	 * Data menu.overview_cell (+ menu.tabs_pane1_two_col.overview_cell); env OVERVIEWCELL_OFF.
	 */
	static #overviewCellUnfold(items, run, normaliser) {
		const cfg = DataService.Data.EmitTemplates.menu?.overview_cell;
		if (!cfg || cfg.enabled === false || !cfg.lead_pattern) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "OVERVIEWCELL_OFF"]) return;
		const lead = new RegExp(cfg.lead_pattern, "iu");
		const strips = (cfg.strip ?? []).map((s) => new RegExp(s, "giu"));
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		for (let k = 0; k < items.length; k++) {
			const it = items[k];
			if (it?.type !== "table") continue;
			const b = it.block, rows = b?.rows ?? [];
			if (rows.length !== 1 || (rows[0] ?? []).length !== 1) continue;
			const cell = String(rows[0][0] ?? "");
			if (!lead.test(cell)) {
				// THE SAME CELL WITHOUT ITS «[Overview]» LINE (menu.overview_cell.tab_heading_lead; env OVERVIEWCELLTAB_OFF): a cell whose
				// first words are the «[tab]» tag and a heading tag, with nothing before the table but the allowed front-matter tags
				const tl = cfg.tab_heading_lead;
				if (!tl || tl.enabled === false || !tl.lead_pattern
					|| (typeof process !== "undefined" && process.env && process.env[tl.env || "OVERVIEWCELLTAB_OFF"])) continue;
				if (!new RegExp(tl.lead_pattern, "iu").test(cell)) continue;
				const after = new Set(tl.only_after_tags ?? []);
				if (!items.slice(0, k).every((p) => p?.type === "tag" && after.has(p.parse?.primary?.tag ?? ""))) continue;
			}
			const own = b.cellParas?.[0]?.[0];
			const paras = Array.isArray(own) && own.length ? own : [cell];
			const clean = (t) => String(t).replace(RED, (m, inner) => {
				let s = inner;
				for (const re of strips) s = s.replace(re, " ");
				return s.trim() ? `\u{1f534}[RED TEXT] ${s.trim()} [/RED TEXT]\u{1f534}` : "";
			});
			const blocks = paras.map(clean).filter((t) => t.trim())
				.map((t) => ({ kind: "para", text: t, links: (b.links ?? []).slice(), wtPage: b.wtPage, list: "", listLevel: 0 }));
			if (!blocks.length) continue;
			const made = PageSplitter.BuildItemStream(blocks, normaliser);
			for (const m of made) m._overviewCell = true;
			items.splice(k, 1, ...made);
			run.overviewCell = true;
			run.AddNote("info", "PageAssembler", "The overview typed in a one-cell [Overview] table was read as the overview menu (its paragraphs, the [tab] markers as tabs).");
			return;   // one overview per module
		}
	}

	/**
	 * THE ONE-CELL TABLE IS THE WRITER'S BOX, NOT A TABLE. A writer often puts one element in a one-row one-cell table —
	 * «[video] [media item 7] <address> / [caption] Possessive Pronoun», «[alert] Did you know …», «[audio item 1] / …» —
	 * and the table renderer cannot show such a cell's tags, so the whole table shipped raw inside a hand-off box (the MTK
	 * leak guard). The human build shows the cell's content as ordinary body every time (the video and its caption, the
	 * alert box, the audio). On the MTK path (not a bilingual module), a free-body one-row one-cell table whose red tags are
	 * all plain elements of `tags` (instruction fragments allowed) and which no bare tag line just before it may own is
	 * replaced, before the page split and the widget scanner, by the items of its cell's paragraphs.
	 * Data dual_language.mtk_leak_guard.one_cell_unfold; env ONECELLUNFOLD_OFF.
	 */
	static #oneCellUnfold(items, run, normaliser, afterScan = null) {
		const dl = DataService.Data.EmitTemplates.elements?.dual_language;
		const lg = dl?.mtk_leak_guard, cfg = lg?.one_cell_unfold;
		if (!dl || dl.enabled === false || !lg || lg.enabled === false || !cfg || cfg.enabled === false) return;
		const env = (k) => typeof process !== "undefined" && process.env && process.env[k];
		if (env(cfg.env || "ONECELLUNFOLD_OFF") || env("MTKGUARD_OFF") || env("MTKREO_OFF")) return;
		if (!run.mtkFlag) return;
		// AFTER THE SCAN (one_cell_unfold.after_scan; env ONECELLAFTERSCAN_OFF): the pass runs a second time over each page once the
		// widget scanner has taken its captures. A one-cell table the scanner left FREE is no widget's data, so the widget look-back
		// below — a guess made before the scan, which kept FRNO902's «[Alert] …» boxes and CHFUN05's video cells raw whenever a
		// widget tag stood within sixty items — gives way to the scanner's own verdict; a captured table is left to its widget. The
		// bundles' item indices move with each splice. Every other guard holds.
		const asCfg = cfg.after_scan;
		if (afterScan && !(asCfg && asCfg.enabled !== false && !env(asCfg.env || "ONECELLAFTERSCAN_OFF"))) return;
		const reo = !env("REOTRANSLATE_OFF") && (/reoTranslate/i.test(run.resolvedRules?.body_class || "") || dl.use_mtk_flag === true
			|| (dl.code_prefixes || []).some((p) => String(run.moduleCode || "").toUpperCase().startsWith(String(p).toUpperCase())));
		if (reo) return;
		const tags = new Set(cfg.tags ?? []);
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		let n = 0;
		for (let k = items.length - 1; k >= 0; k--) {
			const it = items[k];
			if (it?.type !== "table") continue;
			if (afterScan && (it.consumedBy !== undefined || it._consumed)) continue;   // the scanner's: its widget's data
			const b = it.block, rows = b?.rows ?? [];
			if (afterScan) {   // a one-row table of page content that would show a tag (one_cell_unfold.side_cells; env SIDECELLS_OFF)
				const side = PageAssembler.#sideCells(b, run, normaliser, cfg, RED);
				if (side) {
					items.splice(k, 1, ...side);
					const more = side.length - 1;
					if (more) for (const bb of [...(afterScan.bundles ?? []), ...(afterScan.bundles ?? []).flatMap((x) => x.nestedBundles ?? [])]) {
						if (typeof bb.startIndex === "number" && bb.startIndex > k) bb.startIndex += more;
						if (typeof bb.endIndex === "number" && bb.endIndex > k) bb.endIndex += more;
					}
					n++; continue;
				}
			}
			if (rows.length !== 1 || (rows[0] ?? []).length !== 1) continue;
			const cell = String(rows[0][0] ?? "");
			let ok = true, any = false, first = null;
			for (const m of cell.matchAll(RED)) {
				const p = normaliser.Parse(m[1]);
				const t = p?.primary?.tag;
				if (first === null) first = t ?? "";
				if (t) { if (!tags.has(t)) { ok = false; break; } any = true; }
				else if (p?.class !== "instruction" && p?.class !== "noise") { ok = false; break; }
			}
			// the cell opens with a media / callout element (lead_tags) — a heading or body line first is a layout the
			// writer may have meant as a box of its own
			if (!ok || !any || !(cfg.lead_tags ?? []).includes(first) || !/^\s*\u{1f534}\[RED TEXT\]/u.test(cell)) continue;
			// a bare tag line just before the table may own it (a widget's data, a callout's one-cell body)
			let j = k - 1;
			while (j >= 0 && items[j]?.type === "black" && !String(items[j].text ?? "").trim()) j--;
			const prev = items[j];
			if (prev?.type === "tag" && prev.parse?.primary && !String(prev.blackAfter ?? "").trim()) continue;
			// inside a widget's run — a widget tag before the table with no section heading, page boundary or closing tag
			// between them — the table is the widget's (the scanner captures it): left as it is
			let inWidget = false;
			if (!afterScan) for (let w = k - 1, steps = 0; w >= 0 && steps < (cfg.lookback ?? 60); w--, steps++) {
				const q = items[w];
				if (q?.type !== "tag" || !q.parse?.primary) continue;
				const d = q.parse.primary.directive, t = q.parse.primary.tag;
				if (d === "INTERACTIVE" || (d === "SUBTAG" && t !== "data marker")) { inWidget = true; break; }
				if (d === "PAGE_BOUNDARY" || d === "SECTION_MARKER" || d === "CONTAINER_CLOSE" || /^h[1-3]$/.test(String(t))) break;
			}
			if (inWidget) continue;
			// the cell's own paragraphs (the extractor's side-channel), else the whole cell as one paragraph — never a split on
			// « / », which can fall inside a red span («[Alert top / image]»); a paragraph whose red markers do not pair is left
			const own = b.cellParas?.[0]?.[0];
			const sc = cfg.side_cells, paras = (Array.isArray(own) && own.length ? own : [cell]).map((t) => (sc && sc.enabled !== false && !env(sc.env || "SIDECELLS_OFF") ? PageAssembler.#pictureWord(t) : t));
			const paired = (t) => (String(t).match(/\u{1f534}\[RED TEXT\]/gu) ?? []).length === (String(t).match(/\[\/RED TEXT\]\u{1f534}/gu) ?? []).length;
			if (!paras.every(paired)) continue;
			// A CELL THAT OPENS WITH A BARE CALLOUT TAG IS THAT CALLOUT’S BOX (one_cell_unfold.bare_callout_cell; env BARECALLOUTCELL_OFF): the
			// writer types «[Alert]» alone on the cell’s first line and the box’s paragraphs under it (a «[Body] …» line with its button, a
			// closing line). Unfolded line by line the bare tag would ship an EMPTY box with a red flag and its paragraphs free after it, so
			// the cell’s boundary is the box’s: the paragraphs follow the tag and the writer’s own closer form («[End alert]») follows them, so
			// the callout spans the cell (ContentConverter’s span mode) and the body path renders the paragraphs, the button and the note inside it.
			const bc = cfg.bare_callout_cell;
			let cellBox = null;
			if (bc && bc.enabled !== false && !env(bc.env || "BARECALLOUTCELL_OFF") && paras.length >= 2) {
				const p0 = String(paras[0]), m0 = [...p0.matchAll(RED)];
				const t0 = m0.length === 1 ? normaliser.Parse(m0[0][1])?.primary?.tag : null;
				if (t0 && (bc.tags ?? []).includes(t0) && !p0.replace(RED, "").trim()) cellBox = { tag: t0 };
			}
			const blocks = (cellBox ? [...paras, `🔴[RED TEXT] [End ${cellBox.tag}] [/RED TEXT]🔴`] : paras).filter((t) => String(t ?? "").trim())
				.map((t) => ({ kind: "para", text: String(t), links: (b.links ?? []).slice(), wtPage: b.wtPage, list: "", listLevel: 0 }));
			if (!blocks.length) continue;
			const made = PageSplitter.BuildItemStream(blocks, normaliser);
			items.splice(k, 1, ...made);
			if (afterScan) {   // a bundle after the table keeps pointing at its own items (ContentConverter reads bundle.startIndex)
				const delta = made.length - 1;
				if (delta) for (const bb of [...(afterScan.bundles ?? []), ...(afterScan.bundles ?? []).flatMap((x) => x.nestedBundles ?? [])]) {
					if (typeof bb.startIndex === "number" && bb.startIndex > k) bb.startIndex += delta;
					if (typeof bb.endIndex === "number" && bb.endIndex > k) bb.endIndex += delta;
				}
			}
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} one-cell table(s) unfolded into the page body${afterScan ? " after the widget scan (the scanner left them free)" : ""} (the cell's elements, not a raw hand-off table).`);
	}

	/** «[Image] Phase 4 design process (highlight Iterate and Reflect)»: what to do to the picture is a word to the designer, never the learner's. */
	static #pictureWord(t) {
		const m = /^\s*\u{1f534}\[RED TEXT\]\s*\[\s*image\s*\]\s*\[\/RED TEXT\]\u{1f534}\s*([^\u{1f534}]+)$/iu.exec(String(t ?? "")), say = m?.[1].replace(/[*_]/g, "").trim();
		return say && !/https?:/.test(say) && /\([^()]*\b(?:highlight|crop|label|colou?r|insert|add|show)\b[^()]*\)/i.test(say) ? `\u{1f534}[RED TEXT] [Image] [/RED TEXT]\u{1f534}${(/\s*\[IMAGE:[^\]]*\]/i.exec(say) ?? [""])[0]}\u{1f534}[RED TEXT] CS please note the picture: ${say.replace(/\s*\[IMAGE:[^\]]*\]/gi, "")} [/RED TEXT]\u{1f534}` : t;
	}

	/** The items of a one-row content table the leak guard would hide, or null (one_cell_unfold.side_cells; env SIDECELLS_OFF). */
	static #sideCells(b, run, normaliser, cfg, RED) {
		const c = cfg.side_cells;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "SIDECELLS_OFF"])) return null;
		const full = (b?.rows ?? []).map((r, ri) => ({ r: r ?? [], ri })).filter((x) => x.r.some((y) => String(y ?? "").trim()));
		const wide = Math.max(0, ...full.map((x) => x.r.length));
		if (!full.length || full.length > c.max_rows || (full.length > 1 && wide > 2)) return null;
		// column by column: the video, its caption under it, then the box beside them
		const cells = Array.from({ length: wide }, (_, ci) => full.map(({ r, ri }) => ({ x: String(r[ci] ?? ""), ci, ri }))).flat().filter((y) => y.x.trim());
		if (full.length > 1 && cells.some((y) => !/^\s*\u{1f534}\[RED TEXT\]\s*\[/u.test(y.x))) return null;
		if (!cells.length || cells.length > c.max_cells) return null;
		const ok = new Set(c.tags);
		// a one-cell box the pass below knows stays its own
		if (cells.length === 1 && wide === 1) { const T = [...cells[0].x.matchAll(RED)].map((m) => normaliser.Parse(m[1])?.primary?.tag).filter(Boolean); if (T[0] !== "alert" || T.every((t) => (cfg.tags ?? []).includes(t))) return null; }
		if (cells.some((y) => [...y.x.matchAll(RED)].some((m) => new RegExp(c.deny_pattern, "i").test(m[1])))) return null;
		let any = false;
		for (const { x } of cells) for (const m of x.matchAll(RED)) {
			const p = normaliser.Parse(m[1]), t = p?.primary?.tag;
			if (t && !ok.has(t)) return null;
			if (t) any = true; else if (p?.class !== "instruction" && p?.class !== "noise") return null;
		}
		if (!any || !ContentConverter.TableShowsTag(b, run, normaliser)) return null;
		const paired = (t) => (String(t).match(/\u{1f534}\[RED TEXT\]/gu) ?? []).length === (String(t).match(/\[\/RED TEXT\]\u{1f534}/gu) ?? []).length;
		const paras = cells.flatMap(({ x, ci, ri }) => { const own = b.cellParas?.[ri]?.[ci]; return Array.isArray(own) && own.length ? own : [x]; })
			// two links typed on one line are two buttons, each with its own address
			.flatMap((t) => String(t ?? "").split(/(?=\u{1f534}\[RED TEXT\]\s*\[external link\])/iu)).filter((t) => String(t ?? "").trim());
		if (!paras.every(paired)) return null;
		// «[image] Post 1», the name a link: its address goes with it, or nobody could find the picture
		for (const [i, t] of paras.entries()) {
			const m = /^\s*\u{1f534}\[RED TEXT\]\s*\[\s*image\s*\]\s*\[\/RED TEXT\]\u{1f534}\s*([^\u{1f534}]+)$/iu.exec(String(t ?? "")), say = m?.[1].replace(/[*_]/g, "").trim();
			const own = say && !/https?:/.test(say) ? (b.links ?? []).filter((l) => /^https?:/.test(String(l?.target ?? "")) && String(l?.text ?? "").replace(/[*_]/g, "").trim() === say) : [];
			if (own.length === 1) paras[i] = String(t).trimEnd() + " " + own[0].target;
			// «[Image] Phase 4 design process (highlight Iterate and Reflect)» over a pasted picture: a word to the designer, never the learner's
			else paras[i] = PageAssembler.#pictureWord(t);
		}
		return PageSplitter.BuildItemStream(paras.map((t) => ({ kind: "para", text: String(t), links: (b.links ?? []).filter((l) => (l?.target && String(t).includes(l.target)) || (l?.text && String(t).includes(String(l.text).trim()))), wtPage: b.wtPage, list: "", listLevel: 0 })), normaliser);
	}

	/**
	 * A COLOURED BOX INSIDE AN ACCORDION IS THAT PANEL'S DATA. Elsewhere «[coloured box]» is the alert box, which ends a widget's capture,
	 * so an accordion holding one in each panel stopped building. Between an accordion tag and its closer the box's tags go back to the
	 * widget sub-part and the end tag the capture has always read. Data elements.coloured_box_in_widget; env COLOURBOX_OFF.
	 */
	static #colouredBoxInWidget(items) {
		const cfg = DataService.Data.EmitTemplates.elements?.coloured_box_in_widget;
		if (!cfg || cfg.enabled === false) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "COLOURBOX_OFF"]) return;
		const open = new RegExp(cfg.open_pattern, "i"), close = new RegExp(cfg.close_pattern, "i"), box = new RegExp(cfg.box_pattern, "i");
		let inside = false;
		for (const it of items) {
			if (it?.type !== "tag" || !it.parse?.primary) continue;
			const said = String(it.text ?? "");
			if (close.test(said)) { inside = false; continue; }
			if (open.test(said)) { inside = true; continue; }
			if (!inside || !box.test(said)) continue;
			const pr = it.parse.primary;
			if (pr.tag === "alert") it.parse.primary = { ...pr, tag: cfg.sub_tag, directive: cfg.sub_directive };
			else if (pr.tag === "end alert") it.parse.primary = { ...pr, tag: cfg.end_tag, directive: "CONTAINER_CLOSE" };
		}
	}

	/**
	 * A SENTENCE A STRAY PARAGRAPH BREAK CUT IN TWO IS ONE PARAGRAPH. «… were written by hand by» / «the school's first teacher …»: a
	 * plain paragraph of min_words or more ending on a small word with no stop, and a plain paragraph opening lower case after it, are
	 * one sentence; the human joins them. Short lines stay as they are: a poem's line ends the same way.
	 * Data elements.broken_sentence; env BROKENLINE_OFF.
	 */
	static #brokenSentence(run) {
		const cfg = DataService.Data.EmitTemplates.elements?.broken_sentence;
		if (!cfg || cfg.enabled === false) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "BROKENLINE_OFF"]) return;
		const end = new RegExp(cfg.end_pattern, "iu"), open = new RegExp(cfg.open_pattern, "u");
		const blocks = run.wtBlocks ?? [];
		const plain = (b) => b?.kind === "para" && typeof b.text === "string" && !b.text.includes("[RED TEXT]") && !b.list;
		let n = 0;
		for (let i = 0; i + 1 < blocks.length; i++) {
			const x = blocks[i], y = blocks[i + 1];
			if (!plain(x) || !plain(y) || !String(y.text).trim()) continue;
			if (String(x.text).split(/\s+/).filter(Boolean).length < (cfg.min_words ?? 9)) continue;
			if (!end.test(x.text) || !open.test(y.text)) continue;
			x.text = String(x.text).replace(/\s+$/, "") + " " + String(y.text).replace(/^\s+/, "");
			x.links = [...(x.links ?? []), ...(y.links ?? [])];
			y.text = "";
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} sentence(s) cut by a paragraph break joined.`);
	}

	/**
	 * THE WRITER'S BOLD MARKERS INSIDE A LINE ARE NOT TAGS. «• use [bold] **I think**, **I feel** or **I prefer** [end bold] to begin my
	 * opinion sentence»: the red pair sits inside the sentence round words Word already bolds, and the item stream cut the line at the
	 * tag, so a module menu ended at «use» and its other lines fell into the page body. In a paragraph with words before the pair and
	 * bold words inside it, the pair goes; the bold stays. Data elements.inline_bold_pair; env INLINEBOLD_OFF.
	 */
	static #inlineBoldPair(run) {
		const cfg = DataService.Data.EmitTemplates.elements?.inline_bold_pair;
		if (!cfg || cfg.enabled === false) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "INLINEBOLD_OFF"]) return;
		const re = new RegExp(cfg.pair_pattern, "giu");
		const lo = cfg.lone_tag;   // a lone emphasise tag before bold words (elements.inline_bold_pair.lone_tag; env INLINELONE_OFF)
		const lone = lo && lo.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[lo.env || "INLINELONE_OFF"]) ? new RegExp(lo.pattern, "iu") : null;
		const wd = lo?.wide;   // the same tag's other spellings, before any words (elements.inline_bold_pair.lone_tag.wide; env INLINEHL_OFF)
		const wide = wd && wd.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[wd.env || "INLINEHL_OFF"]) ? new RegExp(wd.pattern, "iu") : null;
		let n = 0;
		for (const b of run.wtBlocks ?? []) {
			if (b?.kind !== "para" || typeof b.text !== "string" || !/\[RED TEXT\]/.test(b.text)) continue;
			for (let t = "", i = 0; i < 6 && t !== b.text; i++) {
				t = b.text;
				b.text = t.replace(re, (m, before, inner) => (/\S/.test(before) && /\*\*/.test(inner) ? (n++, before + inner) : m));
				if (lone) b.text = b.text.replace(lone, (m, before, inner) => (n++, before + " " + inner));
				if (wide) b.text = b.text.replace(wide, (m, before, inner) => (n++, before + " " + inner));
			}
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} red bold marker pair(s) inside a line spent (the bold stays).`);
	}

	/**
	 * A TABLE'S FIRST CELL THAT HOLDS THE PAGE'S FLOW IS THE PAGE, NOT THE TABLE. A writer sometimes types the lesson's running
	 * text, its activity tag and the activity's heading into the first cell of a table whose later rows are the activity's real
	 * table, so the whole lesson shipped raw inside one hand-off box. On the MTK path, a free-body table of two or more rows whose
	 * first cell opens with a tag of `lead_tags` and carries an activity tag is replaced, before the page split and the widget
	 * scanner, by the items of that cell's paragraphs, followed by the table's later rows as a table of their own.
	 * Data dual_language.mtk_leak_guard.flow_cell_unfold; env FLOWCELL_OFF.
	 */
	static #flowCellUnfold(items, run, normaliser) {
		const dl = DataService.Data.EmitTemplates.elements?.dual_language;
		const cfg = dl?.mtk_leak_guard?.flow_cell_unfold;
		if (!cfg || cfg.enabled === false || !run.mtkFlag) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "FLOWCELL_OFF"]) return;
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		const actRe = new RegExp(cfg.activity_pattern, "i");
		let n = 0;
		for (let k = items.length - 1; k >= 0; k--) {
			const it = items[k];
			if (it?.type !== "table") continue;
			const b = it.block, rows = b?.rows ?? [];
			if (rows.length < 2) continue;
			const cell = String(rows[0]?.[0] ?? "");
			if (!/^\s*\u{1f534}\[RED TEXT\]/u.test(cell)) continue;
			const reds = [...cell.matchAll(RED)];
			if (!(cfg.lead_tags ?? []).includes(normaliser.Parse(reds[0][1])?.primary?.tag)) continue;
			if (!reds.some((m) => actRe.test(m[1]))) continue;
			const own = b.cellParas?.[0]?.[0];
			const paras = (Array.isArray(own) && own.length ? own : [cell]).filter((t) => String(t ?? "").trim());
			const paired = (t) => (String(t).match(/\u{1f534}\[RED TEXT\]/gu) ?? []).length === (String(t).match(/\[\/RED TEXT\]\u{1f534}/gu) ?? []).length;
			if (!paras.length || !paras.every(paired)) continue;
			const made = PageSplitter.BuildItemStream(paras.map((t) => ({ kind: "para", text: String(t), links: (b.links ?? []).slice(), wtPage: b.wtPage, list: "", listLevel: 0 })), normaliser);
			const rest = { ...it, block: { ...b, rows: rows.slice(1), cellParas: b.cellParas?.slice(1) } };
			items.splice(k, 1, ...made, rest);
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} table(s) whose first cell held the page's flow unfolded into the page body.`);
	}

	/**
	 * THE TEMPLATE'S FRONT-MATTER FIELDS ARE NEVER LEARNER TEXT. A writer's front-matter block typed after the content
	 * start shipped its «Label: value» lines as body paragraphs («Module code: TEFUN02», «Key contacts: <name> <email>»,
	 * «Date submitted: 2024», «Curriculum Level: …»); the human build shows none of them. A free black paragraph whose text
	 * opens with one of the field labels is dropped. Data front_matter_metadata.body_strip; env FRONTMATTERBODY_OFF.
	 */
	static #frontMatterBody(items, run) {
		const cfg = DataService.Data.InputDocRules?.front_matter_metadata?.body_strip;
		if (!cfg || cfg.enabled === false || !cfg.pattern) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "FRONTMATTERBODY_OFF"]) return;
		const re = new RegExp(cfg.pattern, "i");
		let n = 0;
		for (let k = items.length - 1; k >= 0; k--) {
			const it = items[k];
			if (it?.type !== "black" || !re.test(String(it.text ?? ""))) continue;
			items.splice(k, 1);
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} front-matter field line(s) left out of the body (template metadata, not learner text).`);
	}

	/**
	 * A NOTE TO THE DEVELOPER ASKING FOR A BOX TO TYPE IN UNDER EACH QUESTION. «[Activity] [Dev short answer boxes to write in please
	 * for each question]», then a heading, a lead sentence and the numbered questions: the human keeps the heading and the lead in the
	 * activity box and builds the questions as a self check. The note is a developer's instruction, so nothing opened a widget; a
	 * self-check marker is put in front of the first numbered question («1. …») that follows before the activity ends.
	 * Data Tag_Lexicon _meta.box_per_question_request; env BOXPERQ_OFF.
	 */
	static #boxPerQuestion(items, normaliser) {
		const cfg = DataService.Data.TagLexicon?._meta?.box_per_question_request;
		if (!cfg || cfg.enabled === false || !cfg.pattern || !normaliser) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "BOXPERQ_OFF"]) return;
		const re = new RegExp(cfg.pattern, "i");
		const first = new RegExp(cfg.first_question ?? "^\\s*1[.)]\\s+\\S");
		const unRed = (t) => String(t ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "");
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (it?.type !== "tag" || !re.test(Utils.Fold(unRed(it.text)))) continue;
			if ((it.parse?.tags ?? []).some((t) => t.directive === "INTERACTIVE")) continue;   // the note already opens a widget
			for (let k = i + 1; k < Math.min(items.length, i + 1 + (cfg.window ?? 12)); k++) {
				const nx = items[k];
				if (nx?.type === "tag" && (nx.parse?.tags ?? []).some((t) => t.directive === "CONTAINER_CLOSE" || t.directive === "INTERACTIVE")) break;
				const txt = nx?.type === "black" ? nx.text : (nx?.type === "tag" ? nx.blackAfter : "");
				if (!first.test(unRed(txt))) continue;
				const tagText = `[${cfg.as_tag}]`;
				items.splice(k, 0, { type: "tag", text: tagText, blackAfter: "", parse: normaliser.Parse(tagText), block: { text: tagText, links: [] }, _boxPerQuestion: true });
				i = k;
				break;
			}
		}
	}

	/**
	 * THE ACTIVITY'S PREVIEW LINE: a line of interactive tags only, directly under an activity's title, whose every tag is tagged again
	 * before the activity ends, lists what the activity holds; it is no widget of its own and is dropped (see the data's _doc).
	 */
	static #activityPreviewLine(items) {
		const cfg = DataService.Data.TagLexicon?._meta?.activity_preview_line;
		if (!cfg || cfg.enabled === false) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "ACTPREVIEW_OFF"]) return;
		const tagsOf = (it) => (it?.type === "tag" ? it.parse?.tags ?? [] : []);
		const isOpen = (it) => tagsOf(it).some((t) => t.directive === "CONTAINER_OPEN" && /^activity\b/i.test(String(t.tag ?? "")));
		for (let i = items.length - 1; i > 0; i--) {
			const it = items[i];
			const tags = tagsOf(it);
			if (!tags.length || !tags.every((t) => t.directive === "INTERACTIVE") || String(it.blackAfter ?? "").trim()) continue;
			if (!isOpen(items[i - 1])) continue;
			const later = new Set();
			for (let k = i + 1; k < Math.min(items.length, i + 1 + (cfg.window ?? 150)); k++) {
				if (isOpen(items[k]) || tagsOf(items[k]).some((t) => t.directive === "PAGE_BOUNDARY")) break;
				for (const t of tagsOf(items[k])) if (t.directive === "INTERACTIVE") later.add(String(t.tag ?? "").toLowerCase());
			}
			if (tags.every((t) => later.has(String(t.tag ?? "").toLowerCase()))) items.splice(i, 1);
		}
	}

	/**
	 * A BOX TO TYPE IN UNDER EACH SENTENCE, ITS ANSWER IN THE REQUEST («[Typeable box] [correct answer should]» under each numbered
	 * sentence): a run of such pairs becomes a typing bundle — a marker in front, each request the answer alone on its own line.
	 * Data Tag_Lexicon _meta.answer_box_lines; env ANSWERBOX_OFF.
	 */
	static #answerBoxLines(items, normaliser) {
		const cfg = DataService.Data.TagLexicon?._meta?.answer_box_lines;
		if (!cfg || cfg.enabled === false || !cfg.pattern || !normaliser) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "ANSWERBOX_OFF"]) return;
		const re = new RegExp(cfg.pattern, "i");
		const unRed = (t) => String(t ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "");
		const isReq = (it) => it?.type === "tag" && re.test(unRed(it.text))
			&& String(it.blackAfter ?? "").trim() && String(it.blackAfter).trim().split(/\s+/).length <= (cfg.max_answer_words ?? 4);
		const isClose = (it) => it?.type === "tag" && unRed(it.text).trim() === "]" && !String(it.blackAfter ?? "").trim();
		const isQ = (it) => it?.type === "black" && String(it.text ?? "").trim();
		const joinRe = new RegExp(cfg.join_pattern ?? "^(?:and|or|\\/)$", "i");
		const isJoin = (it) => it?.type === "tag" && joinRe.test(unRed(it.text).trim()) && String(it.blackAfter ?? "").trim();
		for (let i = 0; i < items.length; i++) {
			if (!isQ(items[i]) || !isReq(items[i + 1])) continue;
			// the run: question, request (with its joined alternatives «Please … and … help»), [«]»], question, request, …
			const seg = [];
			let k = i;
			while (isQ(items[k]) && isReq(items[k + 1])) {
				const alts = [String(items[k + 1].blackAfter).replace(/\s+/g, " ").trim()];
				let e = k + 2;
				while (isJoin(items[e])) { alts.push(String(items[e].blackAfter).replace(/\s+/g, " ").trim()); e++; }
				const ans = alts.join("||");
				const parse = normaliser.Parse(" " + alts[0] + " ");
				seg.push(items[k], { type: "tag", text: " " + ans + " ", blackAfter: "", parse: { ...parse, class: "noise", primary: null, tags: [] }, block: { text: ans, links: [] }, _answerBox: true });
				while (isClose(items[e])) e++;
				k = e;
			}
			if (seg.length / 2 < (cfg.min_rows ?? 2)) { i = k - 1; continue; }
			const tagText = "[" + (cfg.as_tag ?? "typing") + "]";
			items.splice(i, k - i, { type: "tag", text: tagText, blackAfter: "", parse: normaliser.Parse(tagText), block: { text: tagText, links: [] }, _answerBox: true }, ...seg);
			i += seg.length;
		}
	}

	/**
	 * THE TEMPLATE'S OWN GUIDANCE UNDER A HEADING IS NEVER LEARNER TEXT. The template's italic prompt beside an overview
	 * heading («**Understand:** *Insert big idea from your resource planner (…)*») is cut from a black paragraph and from a
	 * tag's tail before the split and the menu read the item; a paragraph left with no words is dropped. Data
	 * template_prompts; env TEMPLATEPROMPT_OFF.
	 */
	static #templatePrompts(items, run) {
		const cfg = DataService.Data.InputDocRules?.template_prompts;
		if (!cfg || cfg.enabled === false || !cfg.pattern) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "TEMPLATEPROMPT_OFF"]) return;
		const re = new RegExp(cfg.pattern, "gi");
		const words = (s) => /[\p{L}\p{N}]/u.test(String(s ?? "").replace(/[*_]+/g, ""));
		let n = 0;
		for (let k = items.length - 1; k >= 0; k--) {
			const it = items[k];
			if (!it) continue;
			if (it.type === "black" && re.test(String(it.text ?? ""))) {
				re.lastIndex = 0;
				const rest = String(it.text).replace(re, " ").replace(/[ \t]{2,}/g, " ").trim();
				if (words(rest)) it.text = rest; else items.splice(k, 1);
				n++;
			} else if (it.type === "tag" && re.test(String(it.blackAfter ?? ""))) {
				re.lastIndex = 0;
				// the label's colon introduced the prompt — «**Understand:** *Insert …*» keeps «**Understand**», as the label read before
				it.blackAfter = String(it.blackAfter).replace(re, " ").replace(/[ \t]{2,}/g, " ").trimEnd().replace(/:(\s*\*{0,2})$/, "$1") + " ";
				n++;
			}
			re.lastIndex = 0;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} template prompt(s) («Insert … from your resource planner») left out (the template's guidance, not learner text).`);
	}

	static #journalBracketSentence(items, run) {
		const cfg = DataService.Data.EmitTemplates?.activity_wrapper?.journal_instruction_box;
		if (!cfg || cfg.enabled === false || cfg.bracket_sentence === false) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "JOURNALINSTR_OFF"]) return;
		const jRe = new RegExp(cfg.journal_pattern, "i"), vRe = new RegExp(cfg.verb_pattern, "i"), idRe = new RegExp(cfg.id_pattern, "i");
		// the writer's placeholder id («complete activity X.» / «XY.» / «XX.») — a journal sentence too (placeholder; env JOURNALPH_OFF)
		const ph = cfg.placeholder;
		const phRe = ph && ph.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[ph.env || "JOURNALPH_OFF"])
			? new RegExp(ph.id_pattern) : null;
		const stopOn = !!cfg.outer_stop && cfg.outer_stop.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[cfg.outer_stop.env || "JOURNALSTOP_OFF"]);
		let n = 0;
		for (const it of items) {
			if (!it || it.type !== "tag" || it.parse?.primary?.tag !== "activity" || (it.parse.tags ?? []).length !== 1) continue;
			// the sentence's own stop typed after the closing bracket («… activity 2A].» — outer_stop; env JOURNALSTOP_OFF)
			let raw = String(it.text ?? ""), stop = "";
			const os = stopOn ? /[\]}]\s*([.!?])\s*$/.exec(raw) : null;
			if (os) { stop = os[1]; raw = raw.slice(0, os.index + 1); }
			let inner = raw.replace(/^\s*\[/, "").replace(/[\]}]\s*$/, "").trim();
			if (stop && !/[.!?]$/.test(inner)) inner += stop;
			if (/[[\]{}]/.test(inner)) continue;   // a second bracket inside: not one sentence
			const words = inner.split(/\s+/).filter(Boolean).length;
			if (words < (cfg.min_words ?? 5) || words > (cfg.max_words ?? 40)) continue;
			if (!jRe.test(inner) || !vRe.test(inner) || !(idRe.test(inner) || (phRe && phRe.test(inner)))) continue;
			const tail = String(it.blackAfter ?? "");
			it.type = "black";
			it.text = inner + (tail.trim() ? (/^\s*[.,;:!?]/.test(tail) ? tail.trim() : " " + tail.trim()) : "");
			delete it.parse; delete it.blackAfter;
			it._journalSentence = true;
			// the post-pass moves ONLY these sentences out of a box numbered with another id (a writer's black journal line
			// inside her own activity box stays there — the HES form, already the gold's)
			(run._journalTexts ??= new Set()).add(it.text.replace(/[*_]/g, "").replace(/\s+/g, " ").trim().toLowerCase());
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler",
			`${n} red-bracket journal instruction${n > 1 ? "s" : ""} read as the learner's sentence, not an [Activity] opener (journal_instruction_box.bracket_sentence).`);
	}

	/**
	 * THE UNTAGGED WHAKATAUKĪ (KB 07B §7; the gold boxes it where its text survives). A free black
	 * paragraph whose every word is Māori-phonotactic, followed by an English paragraph, is a proverb + translation the writer
	 * typed without the [Whakatauki] tag: the reo item is re-typed as that tag with the reo line as its payload, so the
	 * existing proverb-only callout (reo + english, bold / italic stripped) builds the box. A pair already under a whakatauki
	 * tag and a greeting are left alone. Data callouts.untagged_proverb; env UNTAGPROVERB_OFF.
	 * Refinements: (1) the English line is handed to the box HERE as the
	 * writer's `reo | english` one-line form (split_payload_on_pipe makes it two <p>s) and its own item emptied — by emit time
	 * a later pass has merged it with the paragraphs after it (PHE1005), so the proverb gather would take it for
	 * commentary and leave it out; an "English" line over max_english_chars is commentary and stays free (reo-only box);
	 * (2) a proverb that is a widget's or a strict callout's content (the item before it is an INTERACTIVE directive —
	 * ANZH301 / 302's `[interactive]` — or an owner_tags callout with a payload or more content) is left to it, while a
	 * payload-free owner_tags callout whose whole content is the pair is REPLACED by the whakatauki (AGH1002 / CBI1004 /
	 * CEDT207 / CEDT301 / XDLS901's `[Important]` + proverb — the gold ships the whakatauki alone); (3) the later lines of a writer-TAGGED proverb (a whakatauki tag within
	 * tagged_lookback short lines before it — ENGC204's four-line box) are left to that tag; (4) the writer's bare label
	 * line just before the pair (`Whakataukī`, `[Whakataukī]`, `Whakatauki:`) and an inline `Whakatauki:` prefix are dropped,
	 * as the gold drops them (label_pattern / label_prefix_pattern).
	 */
	/**
	 * THE BLACK-TYPED MEDIA TAG, AFTER THE SCAN. The extractor re-marks a black [H1]–[H6] at a
	 * paragraph head red; a black `[Image …]` / `[Video …]` promoted there would become a widget MEMBER when it
	 * followed an open widget (swallowing the next section). So media tags wait until the page's
	 * widget scan has run: an UNCONSUMED black item that OPENS its paragraph with a bracket the normaliser resolves to a
	 * listed media tag becomes the tag item a red tag builds (`{type: "tag", parse, text, blackAfter, block}` — PageSplitter's
	 * shape), and ContentConverter renders it through the image / video emitter. Data InputDocRules.red_runs.black_lead_tag.
	 * media_after_scan {enabled, env, tags}; env BLACKLEADMEDIA_OFF.
	 */
	static #blackLeadMedia(page, normaliser, run) {
		const cfg = DataService.Data.InputDocRules?.red_runs?.black_lead_tag?.media_after_scan;
		if (!cfg || cfg.enabled === false || !normaliser) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "BLACKLEADMEDIA_OFF"]) return;
		const allow = new Set((cfg.tags ?? ["image", "video"]).map((t) => String(t).toLowerCase()));
		const re = /^(\s*)(\*\*|__)?\[([^\[\]\u{1f534}]{1,200})\]/u;
		const items = page?.items ?? [];
		let n = 0;
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (!it || it.type !== "black" || it.consumedBy !== undefined) continue;
			if (i > 0 && items[i - 1]?.block === it.block) continue;            // not the head of its paragraph
			const m = String(it.text ?? "").match(re);
			if (!m) continue;
			let parse = null;
			try { parse = normaliser.Parse("[" + m[3] + "]"); } catch { parse = null; }
			const tag = parse?.primary?.tag;
			if (!tag || !allow.has(String(tag).toLowerCase())) continue;
			// the CALLOUT fence: a callout box ([alert] / [important] / …) gathers the black text (and headings) after its tag and
			// a tag item ends it — a media line inside that reach stays black (HIS1005 6.0's `[Image Link]` inside an [alert]
			// emptied the box on the first probe). Walk back over black items and heading tags to the nearest other tag.
			if (cfg.callout_fence !== false) {
				const callouts = DataService.Data.EmitTemplates?.callouts?.by_tag ?? {};
				const passTags = new Set(cfg.callout_walk_pass_tags ?? ["body"]);
				let h = i - 1;
				while (h >= 0 && items[h] && (items[h].type === "black"
					|| (items[h].type === "tag" && (/^h[1-6]$/.test(String(items[h].parse?.primary?.tag ?? ""))
						|| passTags.has(String(items[h].parse?.primary?.tag ?? "")) || items[h].parse?.class === "instruction")))) h--;
				const prevTag = h >= 0 && items[h]?.type === "tag" ? String(items[h].parse?.primary?.tag ?? "") : "";
				if (prevTag && Object.prototype.hasOwnProperty.call(callouts, prevTag)) continue;
			}
			items[i] = { type: "tag", parse, text: " [" + m[3] + "] ", blackAfter: (m[2] ?? "") + String(it.text).slice(m[0].length),
				block: it.block, blackLeadMedia: true };
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} media tag(s) typed in black at a paragraph head read as the writer's red tag, after the widget scan.`);
	};

	/**
	 * THE BLACK DEVELOPER NOTE IS A WRITERS NOTE. A writer's note to the developer typed in BLACK ("Note to CS – Please use
	 * Sassoon font.", "DEV: Colour code for phase 2:", "Can we make something like this please?") would ship as learner text; the
	 * human build drops these lines. A black item whose plain text matches red_flag.black_developer_note.pattern — or a heading
	 * tag (heading_tags) whose whole payload does — becomes the writer-instruction item the normaliser already makes of that text
	 * (Parse → class "instruction", no tag), so ContentConverter's instruction path prints the red Writers Note in its place. A
	 * parse that is not a pure instruction is left alone. Data red_flag.black_developer_note; env BLACKDEVNOTE_OFF.
	 *
	 * @param {Object[]} items - the module's body items (mutated in place)
	 * @param {ConversionRun} run
	 * @param {TagNormaliser} normaliser
	 */
	static #blackDeveloperNote(items, run, normaliser) {
		const cfg = DataService.Data.EmitTemplates?.red_flag?.black_developer_note;
		if (!cfg || cfg.enabled === false || !normaliser || !cfg.pattern) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "BLACKDEVNOTE_OFF"]) return;
		const re = new RegExp(cfg.pattern, "i");
		// the whole line that asks the designers to make something («Please crop image to be banner like …»)
		// (black_developer_note.please_design; env DEVPLEASE_OFF)
		const pd = cfg.please_design;
		const rePd = pd && pd.enabled !== false && pd.pattern
			&& !(typeof process !== "undefined" && process.env && process.env[pd.env || "DEVPLEASE_OFF"]) ? new RegExp(pd.pattern, "i") : null;
		// a line that opens by addressing the production team («Creative Services, please source suitable image», «CS please put …»,
		// «Include a drawn up version of image please.») (black_developer_note.team_address; env TEAMADDRESS_OFF)
		const ta = cfg.team_address;
		const reTa = ta && ta.enabled !== false && ta.pattern
			&& !(typeof process !== "undefined" && process.env && process.env[ta.env || "TEAMADDRESS_OFF"]) ? new RegExp(ta.pattern, "i") : null;
		const plain = (s) => String(s ?? "").replace(/<[^>]+>|\*+/g, "").replace(/\s+/g, " ").trim();
		const heads = new Set(cfg.heading_tags ?? []);
		// a black line inside a widget's capture (the nearest tag before it, over black lines only, is a widget tag) is the
		// widget's own content — the hand-off box keeps it as the writer typed it (cfg.inside_widget: false)
		const inWidget = (i) => {
			if (cfg.inside_widget !== false) return false;
			let h = i - 1;
			while (h >= 0 && items[h] && items[h].type === "black") h--;
			const tag = h >= 0 && items[h]?.type === "tag" ? items[h].parse?.primary?.tag : null;
			try { return !!tag && normaliser.GetWidgetTypes(tag).length > 0; } catch { return false; }
		};
		let n = 0;
		for (const [i, it] of items.entries()) {
			if (!it) continue;
			let text = null;
			if (it.type === "black" && !inWidget(i)) text = plain(it.text);
			else if (it.type === "tag" && heads.has(it.parse?.primary?.tag) && !String(it.text ?? "").replace(/\[[^\]]*\]|\u{1f534}\[\/?RED TEXT\]\u{1f534}/gu, "").trim())
				text = plain(it.blackAfter);   // a heading tag whose whole payload is the note
			if (!text || !(re.test(text) || (rePd && rePd.test(text)) || (reTa && reTa.test(text)))) continue;
			const p = normaliser.Parse(text);
			if (p?.class !== "instruction" || p.primary) continue;
			it.type = "tag"; it.parse = p; it.text = text; it.blackAfter = "";
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} black developer note${n > 1 ? "s" : ""} read as the Writers Note, not learner text (red_flag.black_developer_note).`);
	};

	/**
	 * A HIGHLIGHT REQUEST INSIDE A SENTENCE NO LONGER CUTS IT. The writer types a red highlight request in the middle of
	 * a sentence — «Māori perspectives value [highlight text] **mana (personal …)** as key aspects», «Being [highlight text]
	 * **gifted** means …», «[emphasise / highlight text]», «[end highlight]» — and the tag item cut the sentence into two
	 * paragraphs wherever it stood: in the free body, in an accordion pane, on a flip card's back, in an activity box.
	 * «[highlight]» and «[highlight text]» are also the word-select widget's tag names, so the scanner took the request
	 * for a widget inside its host's capture. The human keeps the sentence whole and marks the words in different ways
	 * from page to page (a highlight span, bold or plain), so — once, before the split and the scanner read the stream — a
	 * tag item whose whole text is one such request (the data bare_pattern), standing in the same paragraph between text
	 * that does not end a sentence and text that continues it, is taken out and the two halves joined; the writer's own
	 * marks stay and no mark is guessed. The word / letter / phrase highlighter quiz is never matched.
	 * Data: Emit_Templates.elements.inline_format_request.highlight_forms   Env toggle: FMTREQHILITE_OFF (a word closed by its mark before the request: marked_before, FMTREQMARKED_OFF)
	 */
	static #highlightRequestInSentence(items, run) {
		const base = DataService.Data.EmitTemplates?.elements?.inline_format_request;
		const cfg = base?.highlight_forms;
		if (!cfg || cfg.enabled === false || !cfg.bare_pattern || !Array.isArray(items)) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "FMTREQHILITE_OFF"]) return;
		const reqRe = new RegExp(cfg.bare_pattern, "iu");
		// the highlighter spellings («[word highlighter]» …) join on their own toggle (highlight_forms.highlighter_pattern; env HILITEREJOIN_OFF)
		const hlOn = !!cfg.highlighter_pattern && !(typeof process !== "undefined" && process.env && process.env[cfg.env_highlighter || "HILITEREJOIN_OFF"]);
		// a request that names its words after a comma («[word highlighter, both splash]») is the same request
		// (highlight_forms.highlighter_named; env HILITENAMED_OFF)
		const _hn = cfg.highlighter_named;
		const _hnOn = hlOn && !!_hn && _hn.enabled !== false && !!_hn.pattern && !(typeof process !== "undefined" && process.env && process.env[_hn.env || "HILITENAMED_OFF"]);
		const hlRe = hlOn ? new RegExp(_hnOn ? `(?:${cfg.highlighter_pattern})|(?:${_hn.pattern})` : cfg.highlighter_pattern, "iu") : null;
		// the text before may end in the writer's own closing mark («**and** [bold] listen») — the sentence still runs
		const mb = base.marked_before;
		const mbOn = !!mb && mb.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[mb.env || "FMTREQMARKED_OFF"]);
		const beforeRe = new RegExp((mbOn && mb.before_pattern) || (cfg.before_pattern ?? base.before_pattern ?? "[\\p{L}\\p{N},’'\")]\\s*$"), "u");
		const afterRe = new RegExp((mbOn && mb.after_pattern) || (cfg.after_pattern ?? base.more_forms?.after_pattern ?? "^\\s*(?:\\*{1,2}[\\p{L}\\p{N}]|[.,;:!?)’'\"]|\\p{Ll})"), "u");
		const innerOf = (x) => String(x?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim();
		// the bare bold / italic vocabulary joins on the same terms (stream_bare); a pair's opener and a named request do not
		const sb = base.stream_bare;
		const sbOn = !!sb && sb.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[sb.env || "FMTREQSTREAM_OFF"]);
		const sbRes = sbOn ? [base.bare_request_pattern, base.more_forms?.bare_pattern, mbOn ? mb.bare_pattern : null].filter(Boolean).map((p) => new RegExp(p, "iu")) : [];
		const endRe = sbOn && base.more_forms?.end_pattern ? new RegExp(base.more_forms.end_pattern, "iu") : null;
		const openRe = sbOn && base.bare_request_pattern ? new RegExp(base.bare_request_pattern, "iu") : null;
		const isReq = (x, i) => {
			const t = innerOf(x);
			if (reqRe.test(t) || (hlRe && hlRe.test(t))) return true;
			if (!sbRes.some((r) => r.test(t))) return false;
			if (!endRe) return true;
			// the pair «[bold] words [end bold]» is the later pass's: neither its opener nor its closer joins here
			const nx = items[i + 1], pv = items[i - 1];
			if (!endRe.test(t)) return !(nx && nx.type === "tag" && nx.block === x.block && endRe.test(innerOf(nx)));
			return !(openRe && pv && pv.type === "tag" && pv.block === x.block && openRe.test(innerOf(pv)));
		};
		// THE HIGHLIGHTED WORD IS MARKED (highlight_forms.highlighter_span; env HILITESPAN_OFF). At a highlighter request the marked
		// word — the writer's ✅ (yellow-highlighted) word right before the tag, else the emphasised run right after it — is
		// wrapped in a private-use sentinel pair carrying the form and the colour; ListsAndRuns.inlineMarkup turns the pair into
		// the family's span (the hover definition's own mechanism), so the writer's marks inside it survive the escaping renderer.
		const hs = cfg.highlighter_span;
		const hsOn = !!hs && hs.enabled !== false && hs.request_pattern && Array.isArray(hs.forms) && hs.forms.length
			&& !(typeof process !== "undefined" && process.env && process.env[hs.env || "HILITESPAN_OFF"]);
		const hsReq = hsOn && hlRe ? hlRe : (hsOn ? new RegExp(hs.request_pattern, "iu") : null);
		const hsColour = hsOn && hs.colour_pattern ? new RegExp(hs.colour_pattern, "iu") : null;
		const hsCloser = hsOn && cfg.highlighter_closer_pattern ? new RegExp(cfg.highlighter_closer_pattern, "iu") : null;
		const hsBefore = hsOn ? new RegExp(hs.marked_before_pattern ?? "✅\\s*([^\\s✅]+?)([.,;:!?)’'\"]*)\\s*$", "u") : null;
		// the run closes with the markers it opened with: «**loudly***.*» (a bold word, an italic stop) is «**loudly**», never
		// «**loudly***», whose stray «*» opened an italic inside the highlight that closed outside it
		// (highlighter_span.balanced_after; env HILITEBAL_OFF)
		const hba = hs?.balanced_after;
		const hbaOn = hsOn && !!hba && hba.enabled !== false && !!hba.pattern
			&& !(typeof process !== "undefined" && process.env && process.env[hba.env ?? "HILITEBAL_OFF"]);
		const hsAfter = hsOn ? new RegExp(hbaOn ? hba.pattern : (hs.marked_after_pattern ?? "^(\\s*)((?:\\*{1,3}|_{1,3})[^*_\\n]+?(?:\\*{1,3}|_{1,3}))"), "u") : null;
		// THE «[end highlighting]» CLOSER: the end form typed BEFORE the word («[end highlight]», «[end highlighting]»,
		// «[/highlight]») closes an opener earlier in the same paragraph — the words between are the marked words, so the
		// opener waits for it instead of marking the first emphasised run alone (highlighter_span.end_closer; env HILITEENDCLOSE_OFF)
		const hec = hs?.end_closer;
		const hecRe = hsOn && hec && hec.enabled !== false && hec.pattern
			&& !(typeof process !== "undefined" && process.env && process.env[hec.env ?? "HILITEENDCLOSE_OFF"]) ? new RegExp(hec.pattern, "iu") : null;
		const closerAhead = (i) => {
			if (!hecRe) return false;
			for (let j = i + 1; j < items.length && items[j]?.block === items[i].block; j++) {
				const x = items[j];
				if (x.type !== "tag") continue;
				if (hecRe.test(innerOf(x))) return true;
				if (hsReq && hsReq.test(innerOf(x))) return false;   // another opener first: not this one's closer
			}
			return false;
		};
		const HL0 = String.fromCharCode(0xE002), HL1 = String.fromCharCode(0xE003), HL2 = String.fromCharCode(0xE004);
		const hsForm = hsOn ? hs.forms.findIndex((f) => f && f.module_pattern && new RegExp(f.module_pattern).test(String(run?.moduleCode ?? ""))) : -1;
		// a tick glyph on the marked word (the writer's own ✅, or the parser's answer mark) is the mark itself, never learner text:
		// it leaves with the span (hs.tick_pattern)
		const hsTick = new RegExp("^(?:" + (hs?.tick_pattern ?? "[\u2705\u2714\u2713\u2611]\uFE0F?") + ")+\\s*", "u");
		const hsTickTail = new RegExp("(?:" + (hs?.tick_pattern ?? "[\u2705\u2714\u2713\u2611]\uFE0F?") + ")+\\s*$", "u");
		const hsWrap = (word, formIdx, colour) => HL0 + formIdx + ":" + colour + HL2 + String(word).replace(hsTick, "") + HL1;
		const hsColourFor = (reqText, host) => {
			const f = hs.forms[hsForm];
			const named = hsColour ? reqText.match(hsColour)?.[1]?.toLowerCase() : null;
			if (named) return (f.colour_map ?? {})[named] ?? named;
			if (Array.isArray(f.colour_cycle) && f.colour_cycle.length) {
				const k = (String(host ?? "").split(HL0).length - 1) % f.colour_cycle.length;   // the paragraph's marked words so far
				return f.colour_cycle[k];
			}
			return f.default_colour ?? "";
		};
		let marked = 0;
		let n = 0;
		// THE REQUEST THAT OPENS ITS LINE (highlighter_span.line_opener; env HILITELINEOPEN_OFF): «• [Word highlighter] **First**,
		// wash your hands.» — the request stands first in its paragraph, the marked word straight after it; the paragraph is
		// the writer's line with that word marked, so it stays one line (and keeps the writer's bullet), never a tag item
		const hlo = hs?.line_opener;
		const hloOn = hsOn && hsForm >= 0 && !!hlo && hlo.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[hlo.env ?? "HILITELINEOPEN_OFF"]);
		let opened = 0;
		for (let i = 1; i < items.length; i++) {
			const it = items[i];
			if (!it || it.type !== "tag" || !isReq(it, i)) continue;
			const _hlBul = hloOn && hlo.bullet_pattern && items[i - 1]?.block === it.block && items[i - 1]?.type === "black"
				&& new RegExp(hlo.bullet_pattern, "u").test(String(items[i - 1].text ?? "")) ? items[i - 1] : null;   // the writer's «• » before it
			if (hloOn && (items[i - 1]?.block !== it.block || _hlBul) && hsReq && hsReq.test(innerOf(it)) && !(hsCloser && hsCloser.test(innerOf(it)))
				&& !(hecRe && hecRe.test(innerOf(it))) && !closerAhead(i)) {
				const a0 = String(it.blackAfter ?? "").replace(/^\s+/, ""), ma = a0.match(hsAfter);
				if (ma && a0.slice(ma[0].length).trim()) {
					const colour = hsColourFor(innerOf(it), "");
					const line = ma[1] + hsWrap(ma[2], hsForm, colour) + a0.slice(ma[0].length);
					if (_hlBul) {
						// the words join the bullet's own item and the request item leaves the stream (this pass runs before the
						// split and the scanner): an emptied request left between a panel's lines would make the accordion refuse it
						_hlBul.text = String(_hlBul.text ?? "") + line;
						items.splice(i, 1);
						i--;
					} else {
						it.type = "black";
						it.text = line;
						it.blackAfter = "";
						delete it.parse;
					}
					marked++; opened++;
					continue;
				}
			}
			// the sentence's first half: the item before, or — when that is a request already joined — the item it joined
			let prev = items[i - 1];
			if (prev?._sentenceHost) prev = prev._sentenceHost;
			if (!prev || prev.block !== it.block || (prev.type !== "black" && prev.type !== "tag")) continue;
			const key = prev.type === "black" ? "text" : "blackAfter";
			const before = String(prev[key] ?? ""), after = String(it.blackAfter ?? "");
			if (!before.trim() || !beforeRe.test(before) || !afterRe.test(after)) continue;
			let a = after.replace(/^\s+/, "");
			let bText = before;
			let openerUnmarked = false;
			if (hsForm >= 0 && prev._hlOpenAt != null && prev._hlOpenAt <= bText.length
				&& ((hsReq && hsReq.test(innerOf(it)) && hsCloser && hsCloser.test(innerOf(it))) || (hecRe && hecRe.test(innerOf(it))))) {
				// the CLOSER of an opener / closer pair: the words since the opener are the marked words
				const from = prev._hlOpenAt;
				const words = bText.slice(from).trim();
				delete prev._hlOpenAt;
				if (words) {
					const colour = hsColourFor(innerOf(it), bText.slice(0, from));
					bText = bText.slice(0, from).replace(/\s+$/, "") + " " + hsWrap(words, hsForm, colour);
					marked++;
				}
			} else if (hsReq && hsForm >= 0 && hsReq.test(innerOf(it)) && !(hsCloser && hsCloser.test(innerOf(it))) && closerAhead(i)) {
				// an opener whose «[end highlighting]» closer follows in the paragraph: the closer marks the words between
				openerUnmarked = true;
			} else if (hsReq && hsForm >= 0 && hsReq.test(innerOf(it))) {
				if (hsCloser && hsCloser.test(innerOf(it))) { /* a closer with no opener: nothing to mark */ } else openerUnmarked = true;
				// the writer's highlighted word right before the tag: the block's own highlight marks (block.marks, kind «hl» — the
				// extractor's side-channel; any highlight colour) — the longest mark the text before the tag ends with; the parsed
				// text's ✅ glyph is the fallback
				const bTrim = bText.replace(/\s+$/, "");
				const hlMarks = (it.block?.marks ?? prev.block?.marks ?? []).filter((m) => m && m.kind === "hl" && String(m.text ?? "").trim());
				const endMark = hlMarks.map((m) => String(m.text).trim()).filter((t) => {
					if (!bTrim.endsWith(t)) return false;
					const ch = bTrim.charAt(bTrim.length - t.length - 1);
					return !ch || !/[\p{L}\p{M}\p{N}]/u.test(ch);                        // a whole word, not a tail of one
				}).sort((x, y) => y.length - x.length)[0] ?? null;
				const mb2 = endMark ? null : bText.match(hsBefore);
				if (endMark) {
					openerUnmarked = false;
					const colour = hsColourFor(innerOf(it), bText);
					bText = bTrim.slice(0, bTrim.length - endMark.length).replace(hsTickTail, "") + hsWrap(endMark, hsForm, colour);
					marked++;
				} else if (mb2) {
					openerUnmarked = false;
					const colour = hsColourFor(innerOf(it), bText);
					bText = bText.slice(0, mb2.index).replace(hsTickTail, "") + hsWrap(mb2[1], hsForm, colour) + mb2[2];
					marked++;
				} else {
					const ma = a.match(hsAfter);
					if (ma) {
						openerUnmarked = false;
						const colour = hsColourFor(innerOf(it), bText);
						a = ma[1] + hsWrap(ma[2], hsForm, colour) + a.slice(ma[0].length);
						marked++;
					}
				}
			}
			// «**as**» + «**.** It helps» → «**as.** It helps»: two runs in the same mark meet at a stop
			const b = bText.replace(/\s+$/, ""), mm = mbOn ? /^([*_]+)[.,;:!?)’'"]/.exec(a) : null;
			if (mm && b.endsWith(mm[1])) prev[key] = b.slice(0, -mm[1].length) + a.slice(mm[1].length);
			else prev[key] = b + (/^[.,;:!?)’'"]/.test(a) ? "" : " ") + a;
			if (openerUnmarked) prev._hlOpenAt = String(prev[key]).length - a.length;   // the closer, if one comes, marks from here
			else if (hsReq && prev._hlOpenAt != null && hsReq.test(innerOf(it))) delete prev._hlOpenAt;
			// the request item stays where it stands, its words moved: the scanner and every later pass see the same items
			it.blackAfter = "";
			it._sentenceHost = prev;
			n++;
		}
		if (opened) run.AddNote("info", "PageAssembler", `${opened} highlighter request${opened === 1 ? "" : "s"} opening a line read as that line, its word marked (highlighter_span.line_opener).`);
		if (marked) run.AddNote("info", "PageAssembler", `${marked} highlighted word${marked === 1 ? "" : "s"} marked in the family's form at a highlighter request (inline_format_request.highlight_forms.highlighter_span).`);
		if (n) run.AddNote("info", "PageAssembler", `${n} highlight / formatting request${n === 1 ? "" : "s"} inside a sentence taken out, the sentence kept whole (inline_format_request.highlight_forms / stream_bare).`);
	}

	/**
	 * THE HIGHLIGHTER TAG ON ITS OWN LINE OVER THE WRITER'S HIGHLIGHTED SENTENCES. «[word highlighter]» typed alone above
	 * «Stars ✅winked brightly in the night sky.» marks the words the writer highlighted in the plain paragraphs that follow:
	 * each takes the family's span (the KB's interactive highlightBtn — ListsAndRuns puts the paragraph in div.wordHighlighter —
	 * or the WJFUN static span), through the same sentinel pair the in-sentence pass uses. The colour follows the highlight
	 * colour (the form's colour_cycle, in order of first use) unless the tag names one. A word the text does not hold as
	 * written is left alone. Runs after #highlightRequestInSentence, before the split and the scanner.
	 * Data: Emit_Templates.elements.inline_format_request.highlight_forms.highlighter_span.standalone   Env toggle: HILITESTANDALONE_OFF
	 */
	static #highlighterOverLines(items, run) {
		const cfg = DataService.Data.EmitTemplates?.elements?.inline_format_request?.highlight_forms;
		const hs = cfg?.highlighter_span, st = hs?.standalone;
		if (!st || st.enabled === false || !hs || hs.enabled === false || !cfg.highlighter_pattern || !Array.isArray(hs.forms) || !Array.isArray(items)) return;
		const env = (typeof process !== "undefined" && process.env) ? process.env : {};
		if (env[st.env || "HILITESTANDALONE_OFF"] || env[hs.env || "HILITESPAN_OFF"] || env[cfg.env_highlighter || "HILITEREJOIN_OFF"]) return;
		const formIdx = hs.forms.findIndex((f) => f && f.module_pattern && new RegExp(f.module_pattern).test(String(run?.moduleCode ?? "")));
		if (formIdx < 0) return;
		const form = hs.forms[formIdx];
		const hlRe = new RegExp(cfg.highlighter_pattern, "iu");
		const closeRe = cfg.highlighter_closer_pattern ? new RegExp(cfg.highlighter_closer_pattern, "iu") : null;
		const colourRe = hs.colour_pattern ? new RegExp(hs.colour_pattern, "iu") : null;
		const innerOf = (x) => String(x?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim();
		const HL0 = String.fromCharCode(0xE002), HL1 = String.fromCharCode(0xE003), HL2 = String.fromCharCode(0xE004);
		const maxLines = st.max_lines ?? 15;
		let marked = 0, sites = 0;
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (!it || it.type !== "tag") continue;
			// the request is the item's leading bracket; red words after it are the writer's note on it («[word highlighting] Two
			// colours as outlined below», «[word highlighter] (just highlighting the topic sentence)»)
			const inner = (innerOf(it).match(/^\[[^\]]*\]?/) ?? [""])[0];
			if (!inner || !hlRe.test(inner) || (closeRe && closeRe.test(inner))) continue;
			if (String(it.blackAfter ?? "").trim()) continue;                         // words after it: the in-sentence form
			const prev = items[i - 1];
			if (prev && prev.block === it.block && String(prev.type === "black" ? prev.text : prev.blackAfter ?? "").trim()) continue;
			const named = colourRe ? inner.match(colourRe)?.[1]?.toLowerCase() : null;
			const colours = [];
			const colourFor = (c) => {
				if (named) return (form.colour_map ?? {})[named] ?? named;
				if (Array.isArray(form.colour_cycle) && form.colour_cycle.length) {
					const key = String(c ?? "");
					let k = colours.indexOf(key);
					if (k < 0) { colours.push(key); k = colours.length - 1; }
					return form.colour_cycle[Math.min(k, form.colour_cycle.length - 1)];
				}
				return form.default_colour ?? "";
			};
			let siteMarked = 0;
			for (let j = i + 1, n = 0; j < items.length && n < maxLines; j++) {
				const x = items[j];
				if (!x || x.type !== "black" || x.block === it.block) break;
				if (x.block?.list) break;                                                   // a list item: not a plain paragraph
				n++;
				const marks = (x.block?.marks ?? []).filter((m) => m && m.kind === "hl" && String(m.text ?? "").trim());
				if (!marks.length) continue;
				if (String(x.text ?? "").includes(HL0)) continue;                        // marked already, by its own in-sentence request
				// each mark at its own occurrence (the extractor's nth: how many times its words came before it), placed on the
				// original text and inserted from the right, so a repeated word is marked where the writer marked it
				const text = String(x.text ?? "");
				const hits = [];
				for (const m of marks) {
					const w = String(m.text).trim();
					let at = -1;
					for (let k = 0, p = 0; k <= (m.nth ?? 0); k++) { at = text.indexOf(w, p); if (at < 0) break; p = at + w.length; }
					if (at < 0) continue;
					const before = at > 0 ? text.charAt(at - 1) : "", after = text.charAt(at + w.length);
					// a whole word, never part of one (a mark that opens or closes on punctuation — a speech mark — needs no edge there)
					if ((/^[\p{L}\p{N}]/u.test(w) && /[\p{L}\p{N}]/u.test(before)) || (/[\p{L}\p{N}]$/u.test(w) && /[\p{L}\p{N}]/u.test(after))) continue;
					if (hits.some((h) => at < h.at + h.w.length && h.at < at + w.length)) continue;  // overlapping marks: the first
					hits.push({ at, w, colour: colourFor(m.color) });
				}
				if (!hits.length) continue;
				let out = text;
				for (const h of hits.slice().sort((a, b) => b.at - a.at)) out = out.slice(0, h.at) + HL0 + formIdx + ":" + h.colour + HL2 + h.w + HL1 + out.slice(h.at + h.w.length);
				x.text = out;
				siteMarked += hits.length;
			}
			if (siteMarked) { sites++; marked += siteMarked; }
		}
		if (sites) run.AddNote("info", "PageAssembler", `${marked} highlighted word${marked === 1 ? "" : "s"} under ${sites} highlighter request${sites === 1 ? "" : "s"} on ${sites === 1 ? "its" : "their"} own line marked in the family's form (highlighter_span.standalone).`);
	}

	/**
	 * THE HEADING WHOSE TITLE THE WRITER COLOURED RED. «🔴[H2]🔴 🔴Activity 1A: Agree and Disagreeing🔴»: the tag's own run
	 * carries only the tag, so the heading had no words («Empty [H2]») and the title — the paragraph's one other run, red,
	 * no tag — shipped as a Writers Note (an «Activity N» title opening no activity box). Before the split and the scanner,
	 * a body heading tag with no black words whose paragraph goes on with such runs only (the colour may break the title
	 * into several), ending there or at a bracketed request on the paragraph's next line, takes their words as its text
	 * (no bracket, letters, at most max_words words, not opening with an instruction word), and the runs leave the stream.
	 * Data elements.heading.red_title   Env toggle: HEADREDTITLE_OFF
	 */
	static #redTitleHeading(items, run) {
		const c = DataService.Data.EmitTemplates?.elements?.heading?.red_title;
		if (!c || c.enabled === false || !Array.isArray(items)) return;
		if (typeof process !== "undefined" && process.env && process.env[c.env || "HEADREDTITLE_OFF"]) return;
		const tags = new Set(c.tags ?? ["h2", "h3", "h4", "h5", "h6"]);
		const deny = c.deny_pattern ? new RegExp(c.deny_pattern, "iu") : null;
		const RED = /\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu;
		let n = 0;
		for (let i = 0; i + 1 < items.length; i++) {
			const it = items[i];
			if (it?.type !== "tag" || !tags.has(it.parse?.primary?.tag) || !it.block) continue;
			if (String(it.blackAfter ?? "").replace(/[\s*_]+/g, "")) continue;               // the heading has its own words
			if (String(it.text ?? "").replace(RED, "").replace(/\[[^\]]*\]/g, "").trim()) continue;   // words inside the tag's run
			// the title's red runs (the writer's colour may break it into several: «Fishing» + «by Patrica Grace»), each with no
			// tag and no black words after it
			const own = (x) => x?.type === "tag" && !x.parse?.primary && x.block === it.block
				&& !String(x.blackAfter ?? "").replace(/[\s*_]+/g, "") && !/^\s*\[/.test(String(x.text ?? "").replace(RED, ""));
			let j = i + 1;
			while (own(items[j])) j++;
			if (j === i + 1) continue;
			// the title ends its paragraph, or a bracketed request follows it on the paragraph's next line («[insert diagram: …]»)
			const after = items[j];
			if (after && after.block === it.block && !(after.type === "tag" && /^\s*\[/.test(String(after.text ?? "").replace(RED, "")))) continue;
			const words = items.slice(i + 1, j).map((x) => String(x.text ?? "").replace(RED, " ")).join(" ").replace(/\s+/g, " ").trim();
			if (!words || /[[\]]/.test(words) || !/\p{L}/u.test(words)) continue;
			if (words.split(" ").length > (c.max_words ?? 16) || (deny && deny.test(words))) continue;
			it.blackAfter = ` ${words}`;
			items.splice(i + 1, j - i - 1);
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} heading${n === 1 ? "" : "s"} whose title the writer coloured red read with that title as ${n === 1 ? "its" : "their"} words.`);
	}

	/**
	 * AN AUDIO-ANIMATION REQUEST TYPED IN BLACK IS THE ANIMATION VIDEO. A writer who typed «[Audio Animation 1:» in black
	 * (bold-underlined, linked to the module's audio-script document) and closed the bracket in a red note left a paragraph
	 * the red-tag rule (elements.audio_animation) never sees, so the bracket shipped as learner text. Before the split and
	 * the scanner, such a paragraph — an unclosed bracket naming an audio animation — becomes that tag item (its words, its
	 * paragraph's links), and MediaBuilder builds the animation's video frame and To Do with the writer's link.
	 * Data elements.audio_animation.black_opener   Env toggle: AUDIOANIMBLACK_OFF
	 */
	static #blackAudioAnimation(items, run, normaliser) {
		const aa = DataService.Data.EmitTemplates?.elements?.audio_animation;
		const cfg = aa?.black_opener;
		if (!cfg || cfg.enabled === false || aa.enabled === false || !cfg.pattern || !normaliser || !Array.isArray(items)) return;
		if (typeof process !== "undefined" && process.env && (process.env[cfg.env || "AUDIOANIMBLACK_OFF"] || process.env[aa.env || "AUDIOANIM_OFF"])) return;
		const re = new RegExp(cfg.pattern, "i");
		let n = 0;
		for (const it of items) {
			if (!it || it.type !== "black") continue;
			const t = String(it.text ?? "").replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
			if (!re.test(t)) continue;
			const text = "[" + t.replace(/^\[\s*/, "").replace(/[\s:;,–-]+$/, "") + "]";
			let p = null;
			try { p = normaliser.Parse(text + " "); } catch { p = null; }
			if (!p?.primary) continue;
			it.type = "tag"; it.parse = p; it.text = " " + text + " "; it.blackAfter = "";
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} audio-animation request${n > 1 ? "s" : ""} typed in black read as the animation tag (audio_animation.black_opener).`);
	}

	static #untaggedProverb(items, run, normaliser) {
		const cfg = DataService.Data.EmitTemplates?.callouts?.untagged_proverb;
		if (!cfg || cfg.enabled === false || !normaliser) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "UNTAGPROVERB_OFF"]) return;
		const syl = new RegExp(cfg.syllable_pattern, "i"), punct = new RegExp(cfg.word_strip_pattern, "g");
		const excl = cfg.exclude_pattern ? new RegExp(cfg.exclude_pattern, "i") : null;
		const labelRe = cfg.label_pattern ? new RegExp(cfg.label_pattern, "i") : null;
		const prefixRe = cfg.label_prefix_pattern ? new RegExp(cfg.label_prefix_pattern, "i") : null;
		const sepRe = /\s[|–—]\s/;
		const plain = (s) => String(s ?? "").replace(/<[^>]+>|\*+/g, "").replace(/(?<![A-Za-z])_+|_+(?![A-Za-z])/g, "").normalize("NFC").replace(/\s+/g, " ").trim();
		const words = (s) => plain(s).replace(punct, " ").split(/\s+/).filter(Boolean);
		const empty = (it) => !String(it?.text ?? "").trim() && !String(it?.blackAfter ?? "").trim();
		const maxReo = cfg.max_reo_chars ?? 200;
		const eng0 = (x) => String(x?.text ?? "").trim();
		// The overview's MODULE MENU region — from a `[TITLE BAR]` section marker to the next section marker — is
		// built by the menu builder, not the callout emitter; a proverb there stays as the writer typed it (ENGI202's Understand
		// block). The skip applies to the payload pass only. Data
		// callouts.untagged_proverb.payload_forms.skip_menu_region; env WHKFORMS_OFF.
		const pfc = cfg.payload_forms;
		const menuGuard = !!pfc && pfc.enabled !== false && pfc.skip_menu_region === true
			&& !(typeof process !== "undefined" && process.env && process.env[pfc.env || "WHKFORMS_OFF"]);
		const inMenu = new Set();
		if (menuGuard) {
			let on = false;
			for (let k = 0; k < items.length; k++) {
				const p = items[k]?.type === "tag" ? items[k].parse?.primary : null;
				if (p?.directive === "SECTION_MARKER" || p?.directive === "PAGE_BOUNDARY") { on = p.tag === "title bar"; continue; }
				if (on) inMenu.add(k);
			}
		}
		let n = 0, nOwn = 0;
		for (let k = 0; k < items.length; k++) {
			const it = items[k];
			if (!it || it.type !== "black") continue;
			const reo = plain(it.text);
			if (!reo || reo.length > maxReo || (excl && excl.test(reo))) continue;
			const w = words(it.text);
			if (w.length < (cfg.min_reo_words ?? 4) || !w.every((x) => syl.test(x))) continue;
			let j = k + 1; while (j < items.length && items[j]?.type === "black" && empty(items[j])) j++;
			const nx = items[j];
			if (!nx || nx.type !== "black") continue;
			const ew = words(nx.text).filter((x) => /^[A-Za-zāēīōūĀĒĪŌŪ]+$/.test(x));
			if (ew.length < (cfg.min_english_words ?? 3) || ew.filter((x) => syl.test(x)).length / ew.length >= (cfg.max_english_reo_share ?? 0.5)) continue;
			// (2) / (3): walk back over empties and up to tagged_lookback short black lines — a whakatauki tag there owns
			// this line; the nearest non-empty item an INTERACTIVE tag owns it as its widget's content
			let p = k - 1; while (p >= 0 && items[p]?.type !== "table" && empty(items[p])) p--;
			if (items[p]?.type === "tag" && items[p].parse?.primary?.directive === "INTERACTIVE") continue;
			let owner = null;
			// THE WRITER'S OWN TAG, SEPARATED FROM THE PAIR BY ITS PICTURE: «[Whakatauki]», then the proverb's picture line (an image /
			// video / audio tag, or the red image-reference note with its address) or a bare «[Body Text]» tag, then the pair. The
			// tagged callout gathers only the black text straight after its tag, so it shipped EMPTY with a red flag and this pass
			// boxed the pair a second time (PWYWHA1 / PWY1001 / XGF9004 / GENO901). The gold shows the picture, then ONE box. Walking
			// back over up to max_items such lines to a payload-free whakatauki tag makes that tag the pair's OWNER: it is blanked
			// below and the re-typed pair carries the box, after the picture. Data callouts.untagged_proverb.owner_past_media; env
			// WHKOWNERMEDIA_OFF.
			{
				const opm = cfg.owner_past_media;
				if (opm && opm.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[opm.env || "WHKOWNERMEDIA_OFF"])) {
					const mediaTags = new Set((opm.media_tags ?? ["image", "video", "audio"]).map((t) => String(t).toLowerCase()));
					const urlRe = /https?:\/\//i;
					const skippable = (b) => {
						if (!b) return false;
						if (b.type === "black") return empty(b);
						if (b.type === "assettodo") return true;
						if (b.type !== "tag") return false;
						const bp = b.parse?.primary;
						if (bp && mediaTags.has(String(bp.tag ?? "").toLowerCase())) return true;                       // the picture's own tag
						if (!bp && !/[p{L}p{N}]/u.test(String(b.text ?? "") + String(b.blackAfter ?? ""))) return true;        // a bracket residue («]»)
						if (!bp && (b.parse?.class === "instruction" || b.parse?.class === "noise")
							&& urlRe.test(String(b.text ?? "") + " " + String(b.blackAfter ?? ""))) return true;         // «Image: iStock: …» + address
						return opm.skip_bare_body !== false && String(bp?.tag ?? "") === "body" && !String(b.blackAfter ?? "").trim();
					};
					let o = p, hops = 0;
					while (o >= 0 && hops < (opm.max_items ?? 4) && skippable(items[o])) { if (items[o].type !== "black") hops++; o--; }
					if (hops && items[o]?.type === "tag" && items[o].parse?.primary?.tag === "whakatauki" && !String(items[o].blackAfter ?? "").trim()) {
						owner = items[o];
						p = o;   // the lookback below starts at the tag it would otherwise read as the pair's owner
					}
				}
			}
			if (!owner && items[p]?.type === "tag" && (cfg.owner_tags ?? []).includes(items[p].parse?.primary?.tag)) {
				// a payload-free callout whose WHOLE content is the pair (a tag / the end follows the English) is the writer's
				// proverb box under another name — the gold ships the whakatauki alone (AGH1002, CBI1004, CEDT207, CEDT301,
				// XDLS901); any other owned line stays with its callout
				let e = j + 1; while (e < items.length && items[e]?.type === "black" && empty(items[e])) e++;
				if (String(items[p].blackAfter ?? "").trim() || (e < items.length && items[e]?.type !== "tag")) continue;
				owner = items[p];
			}
			let q = owner && items[p] === owner ? p - 1 : p, back = 0, owned = false;
			while (q >= 0 && back <= (cfg.tagged_lookback ?? 2)) {
				const b = items[q];
				if (b?.type === "tag") { owned = b.parse?.primary?.tag === "whakatauki"; break; }
				if (b?.type !== "black") break;
				if (!empty(b)) { if (plain(b.text).length > maxReo) break; back++; }
				q--;
			}
			if (owned) continue;
			const parse = normaliser.Parse(cfg.retag_as);
			if (parse?.primary?.tag !== "whakatauki") continue;
			if (owner && plain(eng0(nx)).length > (cfg.max_english_chars ?? 200)) continue;
			if (owner) { owner.type = "black"; delete owner.parse; owner.text = ""; owner.blackAfter = ""; nOwn++; }
			// (4) the bare label line before the pair
			if (labelRe && items[p]?.type === "black" && labelRe.test(plain(items[p].text))) { items[p].text = ""; items[p].blackAfter = ""; }
			let payload = String(it.text).trim();
			if (prefixRe) payload = payload.replace(prefixRe, "");
			// (1) the English joins the payload as the writer's one-line `reo | english` form, unless it is commentary
			const eng = eng0(nx);
			if (plain(eng).length <= (cfg.max_english_chars ?? 200) && !sepRe.test(payload) && !sepRe.test(eng)) {
				payload = `${payload} | ${eng}`;
				nx.text = ""; nx.blackAfter = "";
			}
			it.type = "tag"; it.parse = parse; it.blackAfter = payload; it.text = cfg.retag_as;
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} untagged proverb${n > 1 ? "s" : ""} (a reo line + its English) read as ${cfg.retag_as}${nOwn ? ` (${nOwn} in place of a payload-free callout that held only the pair)` : ""} (callouts.untagged_proverb).`);
		// THE PROVERB AS A TAG'S PAYLOAD:
		// the reo line typed on the tag's own line — `[Body] *Tuku iho, he tapu te upoko.*` (PHE1007, BLLR201) or a callout whose
		// whole content is the pair, `[Alert] *Kō ngā tahu ā ō tapuwai inanahi…*` + the English (ANZH105 / 205, SSOG101, XDLS501's
		// `[Important Statement]`) — is the same proverb box; the gold ships div.whakatauki on every one. The tag is re-typed as the
		// whakatauki with `reo | english` as its payload. Data callouts.untagged_proverb.payload_forms; env WHKFORMS_OFF.
		const pf = cfg.payload_forms;
		if (!pf || pf.enabled === false || (typeof process !== "undefined" && process.env && process.env[pf.env || "WHKFORMS_OFF"])) return;
		let n2 = 0;
		for (let k = 0; k < items.length; k++) {
			const it = items[k];
			const tag = it?.type === "tag" ? it.parse?.primary?.tag : null;
			if (!tag || !(pf.tags ?? []).includes(tag) || inMenu.has(k)) continue;
			let pay = String(it.blackAfter ?? "").trim();
			if (prefixRe) pay = pay.replace(prefixRe, "");
			const reo = plain(pay);
			if (!reo || reo.length > maxReo || (excl && excl.test(reo))) continue;
			const w = words(pay);
			if (w.length < (cfg.min_reo_words ?? 4) || !w.every((x) => syl.test(x))) continue;
			let j = k + 1; while (j < items.length && items[j]?.type === "black" && empty(items[j])) j++;
			const nx = items[j];
			if (!nx || nx.type !== "black") continue;
			const ew = words(nx.text).filter((x) => /^[A-Za-zāēīōūĀĒĪŌŪ]+$/.test(x));
			if (ew.length < (cfg.min_english_words ?? 3) || ew.filter((x) => syl.test(x)).length / ew.length >= (cfg.max_english_reo_share ?? 0.5)) continue;
			const eng = eng0(nx);
			if (plain(eng).length > (cfg.max_english_chars ?? 200)) continue;
			if ((pf.whole_content_tags ?? []).includes(tag)) {
				let e = j + 1; while (e < items.length && items[e]?.type === "black" && empty(items[e])) e++;
				if (e < items.length && items[e]?.type !== "tag") continue;   // the callout holds more than the pair: it stays
			}
			const parse = normaliser.Parse(cfg.retag_as);
			if (parse?.primary?.tag !== "whakatauki") continue;
			it.parse = parse; it.text = cfg.retag_as;
			it.blackAfter = !sepRe.test(pay) && !sepRe.test(eng) ? `${pay} | ${eng}` : pay;
			if (it.blackAfter !== pay) { nx.text = ""; nx.blackAfter = ""; }
			n2++;
		}
		if (n2) run.AddNote("info", "PageAssembler", `${n2} proverb${n2 > 1 ? "s" : ""} typed as a tag's payload read as ${cfg.retag_as} (callouts.untagged_proverb.payload_forms).`);
	}

	/**
	 * THE BOLD ACTIVITY ID AFTER A WIDGET TAG (the FRNO family's form): `[Reorder autocheck]]
	 * **2C****Put the conversation together**` — the id and title typed in bold black after the widget tag, so no box would open and
	 * both would ship inside the hand-off box; the gold boxes each as div.activity[number=2C] titled by the bold words. The widget tag
	 * is re-parsed with an `[Activity 2C]` co-tag (the activity + widget span, which opens the numbered box) and the bold id
	 * leaves the tail. A stray bracket span between them (`[Wordfind autocheck] ] **1E**…`, a noise item) hands the tail's id to the
	 * widget tag just before it on the same paragraph. Data Tag_Lexicon _meta.bold_id_widget_activity; env BOLDIDACT_OFF.
	 */
	static #boldIdWidgetActivity(items, run, normaliser) {
		const cfg = DataService.Data.TagLexicon?._meta?.bold_id_widget_activity;
		if (!cfg || cfg.enabled === false || !normaliser) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "BOLDIDACT_OFF"]) return;
		const re = new RegExp(cfg.id_pattern);
		let n = 0;
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (it?.type !== "tag") continue;
			const m = re.exec(String(it.blackAfter ?? ""));
			if (!m) continue;
			let w = it;
			if (!it.parse?.primary && i > 0 && items[i - 1]?.type === "tag" && items[i - 1].block === it.block) w = items[i - 1];
			const p = w.parse?.primary;
			if (!p || p.directive !== "INTERACTIVE" || (w.parse.tags ?? []).some((t) => t.tag === "activity")) continue;
			// the typed form `[Activity 2C – <widget words>]`, so the bold title after the id becomes the box's <h3>
			// (activity_wrapper.embedded_interactive_activity.typed_tag_title); the widget words keep resolving the widget
			const inner = String(w.text ?? "").replace(/[[\]]/g, " ").replace(/\s+/g, " ").trim();
			const text = `[Activity ${m[1]} – ${inner}]`;
			const np = normaliser.Parse(text);
			if (!np?.primary || np.primary.directive !== "INTERACTIVE" || !(np.tags ?? []).some((t) => t.tag === "activity")) continue;
			w.parse = np; w.text = text;
			const tail = String(it.blackAfter).slice(m[0].length);
			if (w !== it) { w.blackAfter = String(w.blackAfter ?? "") + tail; it.blackAfter = ""; }   // the stray bracket's tail moves to its widget
			else it.blackAfter = tail;
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} widget tag${n > 1 ? "s" : ""} followed by a bold activity id read as the activity + widget span (bold_id_widget_activity).`);
	}

	/**
	 * THE ACTIVITY NAMED WITHOUT ITS TAG. The heading that names it («[H3] Activity 2: Proposal»), the picture tag that marks
	 * it («[Insert image – icon for each Dig deeper activity]» over «[H3] Dig deeper») or a label of its own («[Individual
	 * activity]», «[Inline interactive]») opens the activity box, the heading its title. A heading that follows an open
	 * activity tag is that activity's title already. Data Tag_Lexicon _meta.typed_activity_openers; one env a form.
	 */
	static #typedActivityOpeners(items, run, normaliser) {
		const cfg = DataService.Data.TagLexicon?._meta?.typed_activity_openers;
		if (!cfg || cfg.enabled === false || !normaliser) return;
		const form = (k) => { const c = cfg[k]; return c && c.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[c.env]) ? { ...c, re: new RegExp(c.pattern, "i") } : null; };
		const inHead = form("in_heading"), icon = form("icon_tag"), label = form("own_label");
		const head = (it) => it?.type === "tag" && /^h[2-5]$/.test(String(it.parse?.primary?.tag ?? "")), act = (it) => (it?.parse?.tags ?? []).some((t) => t.tag === "activity");
		const bare = (it) => String(it?.text ?? "").replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, " ").replace(/\s+/g, " ").trim();
		const near = (i) => { for (let k = i - 1, n = 0; k >= 0 && n < (cfg.look_back ?? 3); k--, n++) if (act(items[k]) && !icon?.re.test(bare(items[k]))) return true; return false; };
		// an id an activity tag above already carries, on the tag or in the words after it, is that activity's
		const taken = (i, id) => !!id && items.slice(0, i).some((x) => act(x) && new RegExp("(?<![\\d\\w])" + id + "(?![\\d\\w])", "i").test(`${bare(x)} ${x.blackAfter ?? ""}`));
		const open = (it, id) => { const text = `[Activity${id ? " " + id : ""}]${head(it) ? ` [${String(it.parse.primary.tag).toUpperCase()}]` : ""}`, np = normaliser.Parse(text); if (np?.primary?.tag !== "activity") return false; it.parse = np; it.text = text; return true; };
		// the picture tag says which activity it is for: only the heading that starts with that name is one (icon_tag.name_pattern)
		const named = (tag, h) => { const m = icon?.name_pattern ? new RegExp(icon.name_pattern, "i").exec(bare(tag)) : null, w = (m?.[1] ?? "").toLowerCase().trim(); return !w || String(h.blackAfter ?? "").replace(/\*/g, "").trim().toLowerCase().startsWith(w); };
		// an activity opened by its number beside an interactive's name ends where the next numbered interactive opens its own (numbered_widgets.close_before)
		const nw = DataService.Data.TagLexicon?._meta?.activity_heading_cotag?.numbered_widgets;
		if (nw?.close_before && nw.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[nw.env])) {
			const isNw = (x) => x?.type === "tag" && new RegExp(nw.pattern, "i").test(bare(x));
			for (let i = 0; i < items.length; i++) if (isNw(items[i]) && items[i].parse?.primary?.tag === "activity") {
				const e = items.findIndex((x, k) => k > i && (x?.parse?.primary?.tag === "activity" || x?.parse?.primary?.tag === "end activity" || x?.parse?.primary?.directive === "PAGE_BOUNDARY" || isNw(x)));
				if (e > 0 && isNw(items[e]) && items[e].parse?.primary?.tag !== "activity") items.splice(e, 0, { ...items[e], text: "[End activity]", blackAfter: "", parse: normaliser.Parse("[End activity]") });
			}
		}
		let n = 0, last = null;
		for (let i = 0; i < items.length; i++) {
			const it = items[i]; if (it?.type !== "tag") continue;
			if (head(it) && !act(it) && !near(i)) {
				const m = inHead?.re.exec(String(it.blackAfter ?? ""));
				if (m) { if (!taken(i, m[2] ? m[1] + m[2] : "") && open(it, m[2] ? m[1] + m[2] : "")) { // with no lesson to number its boxes, the writer's number stays in the title («Activity 2» on a one-page module)
					if (m[2] || !inHead.keep_unnumbered || items.slice(0, i).some((x) => x?.parse?.primary?.tag === "lesson")) it.blackAfter = String(it.blackAfter).slice(m[0].length).replace(/^\s*\*\*\s*\*\*/, ""); n++;
					if (inHead.whole_box) {   // the heading is the box's title, and the box runs to the next activity or the page's end
						const t = it.blackAfter.split("\n"); t[0] = t[0].replace(/\*\*/g, "").replace(/(?<!\.)\.\s*$/, "").trim(); it.blackAfter = t.join("\n");
						let e = items.findIndex((x, k) => k > i && (x?.parse?.primary?.tag === "activity" || x?.parse?.primary?.tag === "end activity" || x?.parse?.primary?.directive === "PAGE_BOUNDARY" || (head(x) && (inHead.re.test(String(x.blackAfter ?? "")) || x.parse.primary.tag <= it.parse.cotagHeading?.tag))));
						if (e < 0) e = items.length;
						if (items[e]?.parse?.primary?.tag !== "end activity") items.splice(e, 0, { ...it, text: "[End activity]", blackAfter: "", parse: normaliser.Parse("[End activity]") });
					}
				} continue; }
				if (icon) for (let k = i - 1; k >= Math.max(0, i - 2); k--) if (items[k]?.type === "tag" && icon.re.test(bare(items[k]))) { if (named(items[k], it) && open(it, "")) n++; break; }
			}
			if (label && !it.parse?.primary?.tag?.startsWith("h") && label.re.test(bare(it))) {
				const next = items[i + 1];
				if (!String(it.blackAfter ?? "").trim() && head(next)) { if (open(next, "")) { it.text = ""; it.parse = { ...it.parse, primary: null, tags: [] }; items.splice(i, 1); n++; } }
				else if (String(it.blackAfter ?? "").trim() && open(it, "")) {
					n++;
					// a few words after the label are the activity's title; a sentence is its instruction (own_label.title_max_words)
					if (label.title_max_words) {
						const said = String(it.blackAfter).trim(), one = !said.includes("\n") && said.split(/\s+/).length <= label.title_max_words && !/[.!?:]$/.test(said.replace(/\*/g, ""));
						if (one) { const t = "[Activity] [H3]", np = normaliser.Parse(t); if (np?.primary?.tag === "activity") { it.text = t; it.parse = np; } }
						else { items.splice(i + 1, 0, { ...it, text: "[Body]", parse: normaliser.Parse("[Body]"), blackAfter: it.blackAfter }); it.blackAfter = ""; }
					}
					// the box ends where the page's own section headings go on: the next heading no deeper than the one above the label
					const e = last ? items.findIndex((x, k) => k > i && (x?.parse?.primary?.tag === "activity" || x?.parse?.primary?.directive === "PAGE_BOUNDARY" || (head(x) && x.parse.primary.tag <= last))) : -1;
					if (e > 0 && head(items[e]) && !label.re.test(bare(items[e - 1]))) items.splice(e, 0, { ...it, type: "tag", text: "[End activity]", blackAfter: "", parse: normaliser.Parse("[End activity]") });
				}
			}
			if (head(it)) last = it.parse.primary.tag;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} activity box${n > 1 ? "es" : ""} opened from the heading, label or icon that names the activity (typed_activity_openers).`);
	}

	/**
	 * THE CO-TAG'S DUPLICATE-ID GUARD. TagNormaliser gives an `[Activity 2] [H3] Title` span the activity's
	 * primary slot (Tag_Lexicon _meta.activity_heading_cotag); but when the SAME id opens another activity later on the same
	 * page, the writer put the id on a section heading AND on the real activity (MXEX202 lesson 2: `[Activity 2] [H3] Double
	 * or Half` … `[Activity 2] [H3] Fun Water Challenge`; HES1002 2.0) — the gold boxes only the later one and keeps the
	 * first a free heading, while a box on the first shifts every later id by the id de-dupe. Such a span hands the primary
	 * slot back to its heading (the plain parse). Data activity_heading_cotag.duplicate_id_guard; env ACTHDCOTAG_OFF.
	 */
	static #cotagDuplicateId(items, run) {
		const cfg = DataService.Data.TagLexicon?._meta?.activity_heading_cotag;
		if (!cfg || cfg.enabled === false || cfg.duplicate_id_guard === false) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "ACTHDCOTAG_OFF"]) return;
		const idOf = (x) => String(x?.parse?.numbers?.[0] ?? "").toUpperCase();
		let n = 0;
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (it?.type !== "tag" || !it.parse?.cotagHeading || it.parse.primary?.tag !== "activity" || !idOf(it)) continue;
			for (let j = i + 1; j < items.length; j++) {
				const x = items[j];
				if (x?.type !== "tag" || !x.parse?.primary) continue;
				if (x.parse.primary.directive === "PAGE_BOUNDARY") break;
				if (x.parse.primary.tag === "activity" && idOf(x) === idOf(it)) {
					it.parse.primary = it.parse.cotagHeading; n++;
					break;
				}
			}
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} [Activity] + heading co-tag${n > 1 ? "s" : ""} kept as a heading: the same id opens a later activity (activity_heading_cotag.duplicate_id_guard).`);
	}

	/**
	 * THE WRITER'S BARE [Summary] IS AN ALERT BOX TITLED 'Summary' (the AGH family's own tag; the gold boxes the whole
	 * run as `div.alert` headed `<h4>Summary</h4>`). The span resolves to no tag, so left alone it would ship as a Writers
	 * Note with the bullets free. Here it is re-parsed as the data's retag_as (the
	 * plain alert callout) with the tag word as its first content line: the ordinary strict alert path gathers the run and
	 * #alertTitleHeading lifts that short first line to the h4. Data callouts.bare_summary_alert; env SUMMARYALERT_OFF.
	 */
	static #bareSummaryAlert(items, run, normaliser) {
		const cfg = DataService.Data.EmitTemplates?.callouts?.bare_summary_alert;
		if (!cfg || cfg.enabled === false || !normaliser) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "SUMMARYALERT_OFF"]) return;
		const re = new RegExp(cfg.pattern, "i");
		let n = 0;
		for (const it of items) {
			if (!it || it.type !== "tag" || it.parse?.primary || !re.test(String(it.text ?? ""))) continue;
			const parse = normaliser.Parse(cfg.retag_as);
			if (!parse?.primary) continue;
			it.parse = parse; it.text = cfg.retag_as;
			it.blackAfter = cfg.title + (String(it.blackAfter ?? "").trim() ? " " + String(it.blackAfter).trim() : "");
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} bare [Summary] tag${n > 1 ? "s" : ""} read as an alert titled '${cfg.title}' (callouts.bare_summary_alert).`);
	}

	/**
	 * THE WRITER'S «PUT THIS … IN A TEXT BOX» IS A BOX ROUND WHAT FOLLOWS. A request standing alone on its line asking for the
	 * words under it to sit in a text box is re-read as the plain alert callout (no words of its own); the ordinary alert path
	 * gathers the run. Data callouts.text_box_display_alert; env TEXTBOXALERT_OFF.
	 */
	static #textBoxDisplayAlert(items, run, normaliser) {
		const cfg = DataService.Data.EmitTemplates?.callouts?.text_box_display_alert;
		if (!cfg || cfg.enabled === false || !normaliser) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "TEXTBOXALERT_OFF"]) return;
		const re = new RegExp(cfg.pattern, "i");
		let n = 0;
		for (const it of items) {
			if (!it || it.type !== "tag" || String(it.blackAfter ?? "").trim() || !re.test(String(it.text ?? ""))) continue;
			const parse = normaliser.Parse(cfg.retag_as);
			if (!parse?.primary) continue;
			it.parse = parse; it.text = cfg.retag_as; it._textBoxDisplay = true;
			n++;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} «put this in a text box» request${n > 1 ? "s" : ""} read as an alert box (callouts.text_box_display_alert).`);
	}

	/** The data block for a floating (sticky) menu the writer asks for, or null when it is switched off. */
	static #stickyAskedCfg() {
		const c = DataService.Data.EmitTemplates.skeleton?.sticky_nav_asked;
		if (!c || c.enabled === false) return null;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "STICKYNAVASKED_OFF"]) return null;
		return c;
	}

	/**
	 * THE FLOATING MENU THE WRITER ASKS FOR: each «[floating nav]» / «[sticky nav]» tag in the template, with the words typed
	 * after it, as one list of what the menu is to hold (skeleton.sticky_nav_asked; env STICKYNAVASKED_OFF).
	 *
	 * @returns {string[]} the writer's own menu lines (empty when the writer asks for no floating menu)
	 */
	static #stickyNavRequests(items) {
		const c = PageAssembler.#stickyAskedCfg();
		if (!c) return [];
		const re = new RegExp(c.tag_pattern, "i");
		const clean = (s) => String(s ?? "").replace(/\u{1f534}/gu, "").replace(/\[\/?RED TEXT\]/g, "").replace(/[*_]{2,}/g, "").replace(/\s+/g, " ").trim();
		const out = [];
		for (const it of items) {
			const texts = it?.type === "table" ? (it.block?.rows ?? []).flat().map(clean) : [clean(`${it?.text ?? ""} ${it?.blackAfter ?? ""}`)];
			for (const t of texts) if (re.test(t)) {
				const line = t.length > c.max_item_chars ? `${t.slice(0, c.max_item_chars).trim()}…` : t;
				if (!out.includes(line)) out.push(line);
			}
		}
		return out;
	}

	/** One Designer To Do at the top of the first page for the writer's floating menu; the per-line copies of the request go. */
	static #stickyNavTodo(pageProducts, run) {
		const c = PageAssembler.#stickyAskedCfg();
		if (!c || !run.stickyNavAsked?.length || !pageProducts.length) return;
		const copy = new RegExp(c.copy_note_pattern, "gi");
		// nothing a removed note says is lost: its own words join the one list
		const words = (html) => html.replace(/<[^>]+>/g, " ").replace(/&#39;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&")
			.replace(/\s+/g, " ").trim().replace(new RegExp(c.note_prefix_pattern, "i"), "");
		const items = [...run.stickyNavAsked];
		const seen = (t) => items.some((x) => x.includes(t) || t.includes(x));
		for (const p of pageProducts) {
			if (!p.content?.bodyHtml) continue;
			p.content.bodyHtml = String(p.content.bodyHtml).replace(copy, (m) => { const t = words(m); if (t && !seen(t)) items.push(t); return ""; });
		}
		const first = pageProducts.find((p) => p.page?.isOverview) ?? pageProducts[0];
		const note = NotesAndComments.redFlag(Utils.FillTemplate(c.todo, { items: items.join(" · ") }), run, "todo");
		// the note goes at the top of the first column the page already has; a page with none gets a row of its own
		const body = String(first.content.bodyHtml ?? "");
		const open = new RegExp(c.first_column_pattern).exec(body);
		first.content.bodyHtml = open ? `${body.slice(0, open.index + open[0].length)}\n${note}${body.slice(open.index + open[0].length)}`
			: `${c.row_open}\n${note}\n${c.row_close}\n${body}`;
	}

	/** The data block for a glossary asked for in a floating nav, or null when it is switched off. */
	static #stickyGlossaryCfg() {
		const c = DataService.Data.EmitTemplates.skeleton?.sticky_nav_glossary;
		if (!c || c.enabled === false) return null;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "GLOSSNAV_OFF"]) return null;
		return c;
	}

	/**
	 * THE WRITER'S FLOATING-NAV BOX TYPED AS A TABLE. A table whose first cell is the [Floating Nav] tag is the set-up of the
	 * floating navigation (the human ships it as the js/stickyNav.js include, never as page text): it is flagged so the
	 * converter shows it as one Designer/Developer To Do note listing its items. Returns true when such a table names a
	 * glossary — the floating-nav glossary the writer asks for. Data skeleton.sticky_nav_glossary.floating_nav_table;
	 * env FLOATNAVTABLE_OFF.
	 */
	static #floatingNavTable(items, run) {
		const c = DataService.Data.EmitTemplates.skeleton?.sticky_nav_glossary?.floating_nav_table;
		if (!c || c.enabled === false) return false;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "FLOATNAVTABLE_OFF"]) return false;
		const clean = (s) => String(s ?? "").replace(/\u{1f534}/gu, "").replace(/\[\/?RED TEXT\]/g, "").replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
		const lead = new RegExp(c.lead_pattern, "i"), gloss = new RegExp(c.glossary_pattern, "i");
		let asked = false, n = 0;
		for (const it of items) {
			if (it?.type !== "table") continue;
			const cells = (it.block?.rows ?? []).flat().map(clean).filter(Boolean);
			if (!cells.length || !lead.test(cells[0])) continue;
			it._floatingNavTable = true;
			n++;
			if (gloss.test(cells.join(" "))) asked = true;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} floating-nav set-up table${n > 1 ? "s" : ""} read as the nav's set-up, not page text (floating_nav_table).`);
		return asked;
	}

	/** True when any line of the document asks for a glossary in a floating or sticky nav, or says the nav holds one. */
	static #stickyGlossaryAsked(items) {
		const c = PageAssembler.#stickyGlossaryCfg();
		if (!c) return false;
		const re = new RegExp(c.trigger, "i");
		return items.some((it) => re.test(`${it?.text ?? ""} ${it?.blackAfter ?? ""}`.replace(/\s+/g, " ")));
	}

	/**
	 * A module whose glossary sits in a floating nav: the un-built glossary Red Flag goes (the request is a documented
	 * pattern), and a page holding only the glossary is renamed as the module's glossary page.
	 */
	static #glossaryPage(pageProducts, filenames, run) {
		const c = PageAssembler.#stickyGlossaryCfg();
		if (!c || !run.stickyNavGlossary) return;
		const drop = new RegExp(c.module_drop_match, "g");
		pageProducts.forEach((product, i) => {
			const body = String(product.content?.bodyHtml ?? "").replace(drop, "");
			product.content.bodyHtml = body;
			if (!body.includes(c.glossary_match) || product.page?.isOverview) return;
			const start = body.lastIndexOf("<div", body.indexOf(c.glossary_match));
			let depth = 0, end = -1;
			for (const t of body.slice(start).matchAll(/<(\/?)div\b[^>]*>/g)) {
				depth += t[1] ? -1 : 1;
				if (depth === 0) { end = start + t.index + t[0].length; break; }
			}
			if (end < 0) return;
			const rest = (body.slice(0, start) + body.slice(end)).replace(new RegExp(c.note_match, "g"), " ").replace(/<[^>]+>/g, " ");
			if (rest.trim()) return;
			product.page.isGlossaryPage = true;
			product.content.bodyHtml = body.replace(new RegExp(c.page_drop_match, "g"), "");
			filenames[i] = Utils.FillTemplate(c.page_file, { code: run.moduleCode ?? "" });
		});
	}

	/** The glossary page's title and header, in place of the lesson page's. */
	static #glossaryShell(page, run, html) {
		if (!page?.isGlossaryPage) return html;
		const c = DataService.Data.EmitTemplates.skeleton.sticky_nav_glossary, code = run.moduleCode ?? "";
		return html.replace(/<title>[^<]*<\/title>/, `<title>${Utils.FillTemplate(c.title, { code })}</title>`)
			.replace(new RegExp(c.header_match), Utils.FillTemplate(c.page_header, { code }));
	}

	/** True when a position in a page's body sits inside an un-built widget's hand-off box. With closeEnds, a box whose
	 *  own close comes before the position does not contain it, whatever containers open after it (data
	 *  buttons.go_journal.first_reference.box_close_ends_test; env JOURNALBOXEND_OFF). */
	static #inHandoffBox(html, index, open, closeEnds = false) {
		for (let at = html.lastIndexOf(open, index); at >= 0; at = at > 0 ? html.lastIndexOf(open, at - 1) : -1) {
			let depth = 0, closed = false;
			for (const t of html.slice(at, index).matchAll(/<(\/?)div\b/g)) {
				depth += t[1] ? -1 : 1;
				if (closeEnds && depth <= 0) { closed = true; break; }
			}
			if (!closed && depth > 0) return true;
		}
		return false;
	}

	/**
	 * The picture line the writer typed directly before a text-only speech bubble is that bubble's picture: the two
	 * become one speech-bubble row, the text on the left and the picture on the right (the standard bubble's fixed
	 * side). The writer's notes between the two stay before the row; the picture keeps its own markup (a central
	 * character, a stock placeholder and its commented local line). Data interactive_builders.speechBubble.
	 * picture_before_bubble {enabled, env, text_col, image_col}; env SBPICPAIR_OFF.
	 */
	static #pictureBesideBubble(pageProducts, run) {
		const c = DataService.Data.EmitTemplates.interactive_builders?.speechBubble?.picture_before_bubble;
		if (!c || c.enabled === false) return;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "SBPICPAIR_OFF"]) return;
		const re = /(<img class="img-fluid(?: imageCentral)?"[^>]*>)(\s*<!--\s*<img[^>]*>\s*-->)?((?:\s*<p class="cv2-note"[^>]*>[^<]*<\/p>)*)\s*<div class="row speechBubble" layout="speech">\s*<div class="col-12">\s*<div class="bubble-basic no-hover bubble-top">((?:(?!<\/?div\b)[\s\S])*)<\/div>\s*<\/div>\s*<\/div>/g;
		let n = 0;
		for (const product of pageProducts) {
			const html = String(product.content?.bodyHtml ?? "");
			if (!html.includes("bubble-top")) continue;
			const out = html.replace(re, (_m, img, comment, notes, text) => {
				n++;
				return `${notes ? notes.trim() + "\n" : ""}<div class="row speechBubble" layout="speech">\n`
					+ Utils.FillTemplate(c.text_col, { text }) + "\n"
					+ Utils.FillTemplate(c.image_col, { image: img + (comment ? "\n" + comment.trim() : "") }) + "\n</div>";
			});
			if (out !== html) product.content.bodyHtml = out;
		}
		if (n) run.AddNote("info", "PageAssembler", `${n} picture line(s) directly before a speech bubble placed beside it (picture_before_bubble).`);
	}

	/**
	 * The module's first journal button, in page order, becomes the download block
	 * (data buttons.go_journal.first_reference; env JOURNALFIRST_OFF). Later references are left as they are.
	 */
	static #laterJournalHeadings(pageProducts, run) {
		const g = DataService.Data.EmitTemplates.buttons?.go_journal, c = g?.later_references;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env])) return;
		const doc = (u) => String(u ?? "").replace(/[?#].*$/, "").replace(/\/(?:edit|view|copy|preview)$/, "");
		const re = new RegExp(Utils.FillTemplate(c.match, { code: run.moduleCode ?? "journal" }), "gi");
		let first = null, at = -1;
		pageProducts.forEach((product, n) => {
			const html = String(product.content?.bodyHtml ?? "");
			if (first === null) {
				const m = /href="([^"]*)"[^>]*>\s*<div class="button downloadButton">/.exec(html);
				if (!m) return;
				first = doc(m[1]); at = m.index;
			}
			const from = at; at = -1;
			const out = html.replace(re, (all, href, i) => (i < from || (href && doc(href) !== first) || PageAssembler.#inHandoffBox(html, i, g.first_reference?.box_open, true) ? all : Utils.FillTemplate(g.form, { label: g.label })));
			if (out !== html) product.content.bodyHtml = out;
		});
	}

	static #firstJournalDownload(pageProducts, run) {
		const c = DataService.Data.EmitTemplates.buttons?.go_journal?.first_reference;
		if (!c || c.enabled === false) return;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "JOURNALFIRST_OFF"]) return;
		const re = new RegExp(c.reference_match, "gi");
		const ce = c.box_close_ends_test;
		const closeEnds = !!ce && ce.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[ce.env ?? "JOURNALBOXEND_OFF"]);
		for (const product of pageProducts) {
			const html = String(product.content?.bodyHtml ?? "");
			for (const m of html.matchAll(re)) {
				if (PageAssembler.#inHandoffBox(html, m.index, c.box_open, closeEnds)) continue;
				if (m[2] && /\bdownloadButton\b/.test(m[0])) return;   // already the block
				const given = m[1] && !/^docs\//i.test(m[1]) ? m[1] : "";
				const href = given || Utils.FillTemplate(c.default_href, { code: run.moduleCode ?? "" });
				const row = (c.hint_type_rows ?? []).find((r) => new RegExp(r.match, "i").test(given));
				const block = Utils.FillTemplate(c.form, { href, hintType: row?.hint_type ?? c.default_hint_type });
				product.content.bodyHtml = html.slice(0, m.index) + block + html.slice(m.index + m[0].length);
				return;
			}
		}
	}

	/**
	 * Converts ONE module end-to-end: the single entry point that turns an
	 * already-extracted Writers Template (run.wtBlocks, parsed by an earlier
	 * pipeline stage) into finished, ready-to-save HTML pages plus the
	 * interactives hand-off manifest. Fills in run.pages, run.interactives, and
	 * run.outputs on the ConversionRun object passed in.
	 *
	 * THE STAGES, IN ORDER:
	 *   1. Resolve this module's HTML rendering conventions (ConventionResolver)
	 *      — must run after ModuleResolver has already set run.groupKey.
	 *   2. Split the Writers Template's content into an ordered "item stream",
	 *      then split that into pages — one entry in run.pages per lesson or
	 *      overview (PageSplitter).
	 *   3. For each page: scan it for "interactive bundles" (clusters of writer
	 *      content that should become one interactive widget, e.g. a flip-card
	 *      set) BEFORE converting the page's content, so the converter knows
	 *      where to place each widget's placeholder or built-out HTML
	 *      (InteractiveScanner) — then convert the page's content to HTML
	 *      (ContentConverter).
	 *   4. Work out the module's English / Te Reo Māori title, including the
	 *      fallback rules for when the Writers Template's own [TITLE BAR] tag
	 *      was incomplete, ambiguous, or left as unfilled placeholder text.
	 *   5. Build the acknowledgements section (AcksBuilder) — generated for
	 *      every module, whether or not any media actually needs crediting.
	 *   6. Wrap each page's converted content in the shared page chrome
	 *      ("skeleton" HTML — the header/menu/footer common to every page;
	 *      SkeletonBuilder), chaining each page's prev/next footer links to its
	 *      sibling output files, and push the finished HTML onto run.outputs.
	 *   7. Build the {CODE}_interactives.txt hand-off manifest — a plain-text
	 *      worklist of every interactive widget the converter could not fully
	 *      build automatically (ManifestBuilder) — and push it onto
	 *      run.outputs too.
	 *
	 * DATA SHAPES:
	 * A `pageProducts` entry (built internally below, one per page) looks like:
	 *   { page: <the PageSplitter page object>,
	 *     content: <ContentConverter's { html, titleBar, … } result for that page> }
	 * A `run.outputs` entry (this method's final result) looks like:
	 *   { filename: "CODE-00.html", content: "<...finished HTML string...>", kind: "page" }
	 *   { filename: "CODE_interactives.txt", content: "<...manifest text...>", kind: "manifest" }
	 *
	 * @param {ConversionRun} run - the shared scratchpad object for this
	 *   conversion job; must already be prepared with run.wtBlocks (the
	 *   extracted Writers Template content) and run.mediaItems (the parsed
	 *   Media List) before this is called
	 * @param {TagNormaliser} normaliser - the compiled [bracketed tag] matcher
	 *   used throughout the pipeline to recognise and classify writer tags
	 * @returns {Promise<void>} nothing is returned directly — every result is
	 *   written onto the `run` object's pages / interactives / outputs arrays
	 */
	static async AssembleModule(run, normaliser) {
		const naming = DataService.Data.EmitTemplates.output_naming;

		// HTML conventions via the group cascade (series → subject×phase →
		// global) — must run after ModuleResolver set run.groupKey
		ConventionResolver.Resolve(run);

		// ---- [5] split into pages -----------------------------------------
		PageAssembler.#inlineBoldPair(run);   // INLINEBOLD_OFF — before the stream splits the line at the tag
		PageAssembler.#brokenSentence(run);   // BROKENLINE_OFF
		const items = PageSplitter.BuildItemStream(run.wtBlocks, normaliser);
		PageAssembler.#overviewCellUnfold(items, run, normaliser);   // OVERVIEWCELL_OFF — first: every later pass reads the menu's own items
		PageAssembler.#journalBracketSentence(items, run);   // before the split, the scanner and the converter all read the item
		PageAssembler.#bareSummaryAlert(items, run, normaliser);   // SUMMARYALERT_OFF
		PageAssembler.#textBoxDisplayAlert(items, run, normaliser);   // TEXTBOXALERT_OFF
		PageAssembler.#cotagDuplicateId(items, run);   // ACTHDCOTAG_OFF — the co-tag rule's own guard
		PageAssembler.#boldIdWidgetActivity(items, run, normaliser);   // BOLDIDACT_OFF
		PageAssembler.#typedActivityOpeners(items, run, normaliser);   // ACTINHEAD_OFF, ACTICONTAG_OFF, ACTOWNLABEL_OFF
		PageAssembler.#untaggedProverb(items, run, normaliser);   // UNTAGPROVERB_OFF
		PageAssembler.#blackDeveloperNote(items, run, normaliser);   // BLACKDEVNOTE_OFF
		PageAssembler.#highlightRequestInSentence(items, run);   // FMTREQHILITE_OFF — before the scanner reads the request as a widget tag
		PageAssembler.#highlighterOverLines(items, run);   // HILITESTANDALONE_OFF
		PageAssembler.#redTitleHeading(items, run);   // HEADREDTITLE_OFF — before the split and the scanner read the heading
		PageAssembler.#blackAudioAnimation(items, run, normaliser);   // AUDIOANIMBLACK_OFF
		PageAssembler.#colouredBoxInWidget(items);   // COLOURBOX_OFF — before the split and the scanner
		PageAssembler.#flowCellUnfold(items, run, normaliser);   // FLOWCELL_OFF — before the split and the scanner
		PageAssembler.#oneCellUnfold(items, run, normaliser);   // ONECELLUNFOLD_OFF — before the split and the scanner
		PageAssembler.#frontMatterBody(items, run);   // FRONTMATTERBODY_OFF
		PageAssembler.#templatePrompts(items, run);   // TEMPLATEPROMPT_OFF
		PageAssembler.#activityPreviewLine(items);   // ACTPREVIEW_OFF — before the split and the scanner
		PageAssembler.#boxPerQuestion(items, normaliser);   // BOXPERQ_OFF — before the split and the scanner
		PageAssembler.#answerBoxLines(items, normaliser);   // ANSWERBOX_OFF — before the split and the scanner
		run.stickyNavAsked = PageAssembler.#stickyNavRequests(items);   // STICKYNAVASKED_OFF
		const floatingNavGlossary = PageAssembler.#floatingNavTable(items, run);   // FLOATNAVTABLE_OFF
		run.stickyNavGlossary = PageAssembler.#stickyGlossaryAsked(items) || (floatingNavGlossary && !!PageAssembler.#stickyGlossaryCfg());   // GLOSSNAV_OFF
		run.pages = PageSplitter.Split(items, run, normaliser);
		if (!run.pages.length) {
			run.AddNote("error", "PageAssembler",
				"No pages could be assembled from this document — nothing to output.");
			return;
		}

		// ---- [6] scan interactives + convert content ------------------------
		// (scan first so converted pages can place the placeholders; bundle
		// indexes are run-wide and 1-based so the manifest reads naturally)
		const pageProducts = [];
		for (const page of run.pages) {
			const bundles = InteractiveScanner.ScanPage(page, normaliser, run);
			PageAssembler.#blackLeadMedia(page, normaliser, run);   // AFTER the scan (BLACKLEADMEDIA_OFF)
			PageAssembler.#oneCellUnfold(page.items, run, normaliser, { bundles });   // AFTER the scan too: the one-cell tables it left free (ONECELLAFTERSCAN_OFF)
			for (const b of bundles) {
				b.index = run.interactives.length + 1;
				b.page = page;
				run.interactives.push(b);
				// A NESTED sub-bundle absorbed into a host widget (e.g. an accordion
				// panel that swallows a shapeHover widget inside it) is registered right
				// after its host so it gets its own run-wide cv2-index + manifest entry,
				// and so the host's builder can render its honest placeholder by index.
				// The host has already consumed the nested items' range while scanning,
				// so they must never be independently re-scanned as their own bundle.
				for (const nb of (b.nestedBundles ?? [])) {
					nb.index = run.interactives.length + 1;
					nb.page = page;
					run.interactives.push(nb);
				}
			}
			const content = ContentConverter.ConvertPage(page, bundles, run, normaliser);
			pageProducts.push({ page, content });
			// Browser-only progress reporting + a repaint yield. This whole per-page
			// loop runs SYNCHRONOUSLY, so without help the browser's Convert-panel
			// progress bar would never get a chance to redraw until the entire module
			// had finished converting. When (and only when) the browser entry point set
			// run.onProgress, report the page that just finished, then yield one
			// "macrotask" — `await new Promise((resolve) => setTimeout(resolve, 0))`
			// hands control back to the browser's event loop for a single tick so it
			// can repaint the bar — before continuing to the next page. The node
			// command-line entry point never sets run.onProgress, so this whole block is a
			// no-op there: no report, no yield, no change to the batch conversion path
			// (this is display machinery only, not conversion prep).
			if (run.onProgress) {
				run.onProgress("pages", pageProducts.length, run.pages.length);
				await new Promise((resolve) => setTimeout(resolve, 0));
			}
		}

		// The overview page's title bar (its [TITLE BAR]-tagged content in the Writers
		// Template, holding the English title and, for bilingual modules, the Te Reo
		// Māori title) feeds every lesson page's fallback title.
		const overviewProduct = pageProducts.find((p) => p.page.isOverview) ?? pageProducts[0];
		run.englishTitle = overviewProduct?.content.titleBar.english ?? "";
		run.teReoTitle = overviewProduct?.content.titleBar.teReo ?? "";
		// The overview page is where the BLL "Module N -" title-prefix family gets
		// decided (see the title-bar handling further down this file). Remember that
		// decision on the run itself so every OTHER page in this module — not just
		// the overview — also renders its own title h1 with the same lowercase span.
		run.modulePrefix = overviewProduct?.content.titleBar.modulePrefix === true;

		// "MODULE NAME" METADATA TITLE (the PNR101/102/104 MTK
		// "Te Aka Taumatua" bilingual family). This template has NO [TITLE BAR]
		// payload anywhere (the drop-down-menu table's [TITLE BAR] row is left
		// empty); the module's bilingual title lives in the front-matter metadata
		// table's "Module Name" row instead ("Ngā tau: 1 | Numbers: 1"). When no
		// title was derived at all, pipe-split that value and ship its halves in
		// PAYLOAD ORDER (Te Reo first in the gold — the same positional
		// slot convention the ordinary title splits use; see the CEDW501 note in
		// ContentConverter). This runs BEFORE the Course backup below so a course
		// CODE ("PNR9000") can never become the title.
		// Data: elements.dual_language.dropdown_menu.title_from_module_name +
		// front_matter_metadata.table_row_fields. Env toggle: REODROPMENU_OFF
		// (the metadata capture is also disabled by it, so this never fires).
		{
			const ddCfg = DataService.Data.EmitTemplates.elements?.dual_language?.dropdown_menu;
			const ddOn = ddCfg && ddCfg.enabled !== false && ddCfg.title_from_module_name !== false
				&& !(typeof process !== "undefined" && process.env && process.env.REODROPMENU_OFF);
			const modName = run.metadata?.moduleName;
			if (ddOn && modName && !run.englishTitle && !run.teReoTitle) {
				const parts = String(modName).split(/\s*\|\s*/).map((s) => s.trim()).filter(Boolean);
				if (parts.length) {
					run.englishTitle = parts[0];
					run.teReoTitle = parts.slice(1).join(" | ");
					run.AddNote("info", "PageAssembler",
						`No [TITLE BAR] title — using the front-matter "Module Name" metadata "${modName}" as the module title (MTK drop-down-menu template).`);
				}
			}
		}

		// The title typed as a front-matter instruction ("[Insert title H1: What the arts have in common]",
		// ARFUN01 — no [TITLE BAR] anywhere) is the module title when nothing else gave one. Data
		// header.title_split.title_instruction (ModuleResolver captures it); env TITLEINSTR_OFF.
		if (!run.englishTitle && !run.teReoTitle && run.metadata?.titleInstruction
			&& !(typeof process !== "undefined" && process.env && process.env.TITLEINSTR_OFF)) {
			run.englishTitle = run.metadata.titleInstruction;
			run.AddNote("info", "PageAssembler",
				`No [TITLE BAR] title — using the writer's title instruction "${run.metadata.titleInstruction}" from the front matter (title_split.title_instruction).`);
		}

		// English-title BACKUP: the module must never ship with a Te-Reo-only
		// title. When the [TITLE BAR] gave a SINGLE title that does NOT match
		// the front-matter Course (i.e. it's the Te Reo name), promote that
		// lone title to the Te Reo slot and use Course as the English title
		// (front_matter_metadata.course_is_english_title_backup; as in
		// OSAI301, whose payload is only "Kirirarautanga Matihiko AI").
		// The MTK / Te Reo Rangatira title source: the TRR1xx docx leaves its
		// [TITLE BAR] rows empty and has no Module
		// Name row, so both run titles are still empty here. Sources, in order: the first
		// [H1] / [Title Bar] item anywhere whose text carries a pipe (the per-page
		// "TRR102 The vowels: Aa | Ngā Oropuare: Aa" repetition, code stripped, halves in
		// payload order), else the Module Code cell's remainder (metadata.moduleCodeTitle:
		// a pipe, or one spaced dash with a macron on exactly one side, splits it). The
		// skeleton orders the pair Māori-first for these modules (header.mtk_titles).
		{
			const mtk = DataService.Data.EmitTemplates.header?.mtk_titles;
			const mtkOn = mtk && mtk.enabled !== false
				&& !(typeof process !== "undefined" && process.env && process.env[mtk.env ?? "MTKTITLES_OFF"])
				&& new RegExp(mtk.body_class ?? "reoTranslate", "i").test(String(run.resolvedRules?.body_class || ""));
			if (mtkOn && !run.englishTitle && !run.teReoTitle) {
				const code = String(run.moduleCode || "");
				const esc = code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
				const stripCode = (s) => code ? String(s).replace(new RegExp("^\\s*" + esc + "\\s*[:\\-\u2013\u2014]?\\s*", "i"), "") : String(s);
				const tidy = (s) => String(s ?? "").replace(/\*+/g, "").replace(/^[\s:\-\u2013\u2014|]+|[\s:\-\u2013\u2014|]+$/g, "").replace(/\s+/g, " ").trim();
				let parts = null, src = "";
				const tags = new Set(mtk.repetition_tags ?? ["h1", "title bar"]);
				outer: for (const p of run.pages) {
					for (const it of (p.items ?? [])) {
						if (it.type !== "tag" || !tags.has(it.parse?.primary?.tag)) continue;
						const txt = tidy(stripCode(tidy(it.blackAfter || "")));
						if (!txt.includes("|")) continue;
						const h = txt.split("|").map(tidy).filter(Boolean);
						if (h.length >= 2) { parts = h.slice(0, 2); src = `[${it.parse.primary.tag}] repetition on page ${p.lessonLabel}`; break outer; }
					}
				}
				const cell = tidy(run.metadata?.moduleCodeTitle);
				// the [H1] line may be a LESSON's title: when the Module Code cell names the module and neither half of the line
				// matches it, the cell wins; a stray code at the line's head goes (header.mtk_titles.cell_title; env MTKCELLTITLE_OFF)
				const ct = mtk.cell_title;
				if (parts && ct && ct.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env[ct.env ?? "MTKCELLTITLE_OFF"])) {
					const lead = new RegExp(ct.leading_code_pattern, "i");
					parts = parts.map((h) => tidy(h.replace(lead, "")));
					const letters = (s) => Utils.Fold(s).replace(/[^a-z0-9]/g, "");
					if (cell && !parts.some((h) => letters(h) === letters(cell))) parts = null;
				}
				if (!parts && cell) {
					const M = /[\u0101\u0113\u012b\u014d\u016b\u0100\u0112\u012a\u014c\u016a]/;
					if (cell.includes("|")) parts = cell.split("|").map(tidy).filter(Boolean).slice(0, 2);
					else {
						const d = cell.split(/\s+[\u2013\u2014\-]\s+/);
						parts = (d.length === 2 && (M.test(d[0]) !== M.test(d[1])) && d.every((h) => tidy(h).replace(/[^A-Za-zÀ-ſ]/g, "").length >= 3)) ? d.map(tidy) : [cell];
					}
					src = "the Module Code cell";
				}
				if (parts && parts.length) {
					run.englishTitle = parts[0];
					run.teReoTitle = parts[1] ?? "";
					run.AddNote("info", "PageAssembler",
						`No [TITLE BAR] / Module Name title — MTK module title taken from ${src}: "${parts.join(" | ")}".`);
				}
			}
		}
		const tb = overviewProduct?.content.titleBar;
		const course = run.metadata?.course;
		const titlePhOn = (DataService.Data.EmitTemplates.header.title_split.placeholder_title_rule?.enabled !== false)
			&& !(typeof process !== "undefined" && process.env && process.env.TITLEPH_OFF);
		if (titlePhOn && course && !run.englishTitle) {
			// Sometimes EVERY half of the [TITLE BAR] tag was left as unreplaced
			// template placeholder text (e.g. the writer never filled in 'MODULE TITLE
			// TE REO') — meaning there is NO real title anywhere in the Writers
			// Template. In that case, fall back to the front-matter Course field as the
			// SINGLE English title and ship NO Te Reo title at all (we only ever show
			// both languages when both are genuinely present in the source document;
			// we never invent the missing one). Env toggle TITLEPH_OFF reverts this
			// whole rule, falling back instead to a narrower check for what
			// counts as "placeholder text".
			// Before the Course, the front matter's own title fields: the Module code
			// value's words after the code, or the Subject under a programme-banner
			// Course (placeholder_title_rule.front_matter_titles; env FMTITLE_OFF).
			const fmt = PageAssembler.#frontMatterTitle(run);
			if (fmt) {
				run.englishTitle = fmt.parts[0];
				run.teReoTitle = fmt.parts[1] ?? "";
				run.AddNote("info", "PageAssembler",
					`[TITLE BAR] held only placeholder text — using the front-matter ${fmt.src} "${fmt.parts.join(" | ")}" as the module title (not the Course "${course}").`);
			} else {
				run.englishTitle = course;
				run.teReoTitle = "";
				run.AddNote("info", "PageAssembler",
					`[TITLE BAR] held only placeholder text — using the front-matter Course "${course}" as the English title; no Te Reo title (the real one is not in the WT).`);
			}
		} else if (tb?.single && course
			// a REAL title left after dropping a placeholder half (mixed bar) is the
			// English title — NOT Te Reo — so don't run the lone-title promotion on it
			&& !(titlePhOn && tb?.droppedPlaceholder)
			// The lone-title → Te Reo promotion below assumes that when the Writers
			// Template's [TITLE BAR] gives just ONE title, and that title differs from
			// the front-matter Course field, the lone title must be the Te Reo name
			// (this rule exists to handle a module like OSAI301, whose only title text
			// is "Kirirarautanga matihiko AI"). That assumption MISFIRES when the lone
			// title is actually the ENGLISH module title and the Course field just
			// happens to hold a broader subject name instead: a WT title of
			// "*KEEPING IT REAL*" with Course "Communication" (ENGC102) would ship
			// <h1>Communication</h1> as the English title (wrong — that's just the
			// subject name) with "Keeping it real" shoved into the Te Reo slot; a
			// Māori Course name ("Te Ara Hou", ENGS302) could even land in the
			// ENGLISH slot. GUARD:
			// only promote the lone title to the Te Reo slot when it is ACTUALLY
			// written in Te Reo Māori (the Māori alphabet never uses the letters
			// b c d f j l q s v x y z; it only uses g/h/k/m/n/p/r/t/w plus vowels +
			// macrons, including the ng/wh digraphs). An English lone title is left as
			// the English title, with no Te Reo title invented out of nothing (the
			// real Te Reo title, if this module has one, simply isn't present anywhere
			// in this WT, so we don't guess at it). OSAI301 is still promoted.
			// Data flag: header.title_split.lone_title_maori_guard; env: LONETITLE_OFF.
			&& this.#loneTitleIsTeReo(run.englishTitle)
			&& Utils.Fold(run.englishTitle).replace(/\s+/g, "")
				!== Utils.Fold(course).replace(/\s+/g, "")) {
			run.teReoTitle = run.englishTitle;   // the lone WT title was Te Reo
			run.englishTitle = course;
			run.AddNote("info", "PageAssembler",
				`[TITLE BAR] held only "${run.teReoTitle}" (no English) — using the front-matter Course "${course}" as the English title; Te Reo kept as the second title.`);
		}
		// the skeleton reads the run-level titles; refresh the overview
		// product's titleBar so the header h1s reflect the backup
		if (overviewProduct) {
			overviewProduct.content.titleBar.english = run.englishTitle;
			overviewProduct.content.titleBar.teReo = run.teReoTitle;
		}

		// ---- [6b] acknowledgements — ALWAYS generated (policy) --------------
		const acksHtml = await AcksBuilder.Build(run);

		// ---- [7]+[8] skeleton wrap + emit -----------------------------------
		const code = run.moduleCode ?? "MODULE";
		// page filenames are deterministic — compute them all first so each
		// page's footer can link to its prev/next siblings (page chaining).
		// Through the shared PageFileNames helper (the library
		// {code}_{lesson}_{part}.html form; env PAGENAME_OFF = the dash form).
		const filenames = PageAssembler.PageFileNames(run);
		PageAssembler.#glossaryPage(pageProducts, filenames, run);   // GLOSSNAV_OFF
		PageAssembler.#stickyNavTodo(pageProducts, run);   // STICKYNAVASKED_OFF
		// Change Ledger CL-0044 (constraint 71): footer nav
		// hrefs ship EMPTY — prev/next/home alike; D2L wires the real links at
		// publish time. The gold library's hrefs are empty too (the populated
		// few are the publish-time D2L quickLink wiring itself), so this
		// matches both the design-team directive AND the gold. The per-position
		// <li> composition (value_map) is unchanged — only the href fill.
		// Data footer.nav_links_empty.enabled; env FOOTEREMPTY_OFF restores
		// sibling chaining.
		const footerEmpty = (DataService.Data.EmitTemplates.footer?.nav_links_empty?.enabled === true)
			&& !(typeof process !== "undefined" && process.env && process.env.FOOTEREMPTY_OFF);
		PageAssembler.#pictureBesideBubble(pageProducts, run);   // SBPICPAIR_OFF
		PageAssembler.#firstJournalDownload(pageProducts, run);   // JOURNALFIRST_OFF
		PageAssembler.#laterJournalHeadings(pageProducts, run);   // JOURNALLATER_OFF
		pageProducts.forEach(({ page, content }, i) => {
			// A lesson's opening Purpose / Key Ideas / Reflective prompt sections fill its empty lesson menu as tabs (MenuBuilder.SectionsToLessonMenu;
			// menu.sections_to_lesson_menu; env MENUSECTIONS_OFF).
			const html = MenuBuilder.SectionsToLessonMenu(run, page, PageAssembler.#glossaryShell(page, run, MenuBuilder.PlainLabelsRun(run, MenuBuilder.ListItemCase(MenuBuilder.UnitStandardLines(MenuBuilder.ReoGoalLists(SkeletonBuilder.BuildPage({
				page, content, run,
				// first page carries the acks block (after #footer);
				// historical last-page placement is superseded — never copy it
				acksHtml: i === 0 ? acksHtml : "",
				isFinal: i === pageProducts.length - 1 && pageProducts.length > 1,
				// CL-0044: hrefs empty by default; FOOTEREMPTY_OFF restores chaining
				prevHref: footerEmpty ? "" : (i > 0 ? filenames[i - 1] : ""),
				nextHref: footerEmpty ? "" : (i < pageProducts.length - 1 ? filenames[i + 1] : ""),
			})))))));
			run.outputs.push({
				filename: filenames[i],
				// tab-indented for hand-editing/debugging, matching the human-developed
				// modules' formatting. Before formatting, two clean-up passes run over
				// the finished page HTML, in this order: OmitPlaceholderResidue strips
				// the left-over debris of an omitted, unfilled template prompt (an empty
				// bullet point plus its internal cv2-omit marker) from anywhere on the
				// page — the menu and the acknowledgements section included, not just
				// the main body. TidyDeveloperNotes then cleans up developer-facing
				// comment notes: it relocates any comment note that ended up inside the
				// module menu out into the body instead, merges ("coalesces") runs of
				// consecutive same-prefix notes into one, and drops bare addressee cues
				// that carry no actual content.
				// THE ORDER MATTERS: OmitPlaceholderResidue must run BEFORE
				// TidyDeveloperNotes, so an already-omitted placeholder prompt can never
				// be accidentally relocated or merged back in by the tidy-up pass.
				// DOMAIN LINK-TEXT DISPLAY (as in the BLL241 supervisor note): a
				// link on a configured domain whose visible text
				// is itself a URL shows the domain's canonical display form
				// ("https://speldsa.org.au") while the href keeps the full deep URL.
				// Applied to the page BEFORE the acknowledgements block only — the
				// human developers keep the FULL URL text in their acknowledgements
				// and canonicalise it in the body.
				// Data: Emit_Templates elements.link_text_display; env LINKTEXT_OFF.
				// NO-EMOJI RULE (Change Ledger CL-0051): after the note
				// tidy and BEFORE the link-text pass, EmojiStrip removes emoji from
				// the rendered writer content (Extended_Pictographic clusters minus
				// the ledger's exempt ticks & crosses; arrows become plain arrows;
				// 2+ consecutive emoji-prefixed lines become a <ul>; ONE red
				// disclosure note per affected page, built through the standard
				// NotesAndComments.redFlag machinery so the note scheme and
				// NOTESCHEME_OFF apply to it like any other note). Applied to the
				// page BEFORE the acknowledgements block only — the acks keep
				// their verbatim oEmbed titles and the converter's own ❗ ack-todo
				// markers. Verbatim zones (cv2-interactive hand-off boxes,
				// cv2-note / cv2-comment quotes) are skipped inside the pass.
				// Data: Input_Doc_Rules.emoji_strip; env EMOJISTRIP_OFF.
				// TYPED-NUMBER RUNS → <ol> (KB constraint 42): after the
				// emoji pass and BEFORE the link-text pass, TypedNumberList turns a
				// run of consecutive plain <p>s whose text opens with sequential typed
				// numbers ("1. …", "2. …") into one semantic <ol> (start="N" when the
				// run does not begin at 1), the typed number stripped. Body only; the
				// same verbatim zones as EmojiStrip plus the built widgets that own
				// their inner shape (flipCard / dragAndDrop / carousel / …).
				// Data: Emit_Templates body_region.typed_number_list; env TYPEDOL_OFF.
				content: HtmlFormatter.Indent(
					(() => {
						// the unfilled Connections sample leaves the page (NotesAndComments.OmitTemplateSample;
						// red_flag.omit_template_sample; env TEMPLATESAMPLE_OFF) — beside the placeholder-residue pass.
						// A tagged list pair typed in each other's columns swaps its language tags (BilingualBuilder.LangSwapLists;
						// dual_language.lang_swap_lists; env REOLANGSWAP_OFF).
						// A page that looks empty gets the red «Missing content» To Do first in its body (NotesAndComments.FlagBlankPage;
						// red_flag.blank_page_flag; env BLANKFLAG_OFF) — after the note tidy, so a note moved out of the menu is already there.
						// The picture the writer pasted under a note goes straight after that note (MediaBuilder.PlaceNotePictures;
						// pasted_pictures.files_only.include_after_red.place_on_page; env PASTEDAFTERREDPLACE_OFF) — before the note tidy, so the picture
						// follows its own note and the notes after it stay a separate note.
						let tidied = NotesAndComments.FlagBlankPage(NotesAndComments.TidyDeveloperNotes(NotesAndComments.StaffLines(MediaBuilder.PlaceNotePicturesAndTwins(BilingualBuilder.LearntTickBox(BilingualBuilder.LangSwapLists(BilingualBuilder.TickPairLists(
							NotesAndComments.OmitTemplateSample(NotesAndComments.OmitPlaceholderResidue(html))))), run))), run, filenames[i]);
						// Adjacent sibling lists join into one (body_region.merge_adjacent_lists; env ULMERGE_OFF) — after TypedNumberList, before the link-text pass.
						// A bare list-number paragraph leaves the page (body_region.lone_list_number; env LONENUM_OFF) — after TypedNumberList.
						// An orphan punctuation block merges onto the text before it or leaves (ListsAndRuns.OrphanPunctuation;
						// body_region.orphan_punctuation; env ORPHANPUNCT_OFF) — after the emoji pass, before TypedNumberList.
						// The Writers Template's own hint line («Learning outcome/intentions for the lesson») leaves the page
						// (ListsAndRuns.TemplateHintLine; body_region.template_hint_line; env HINTLINE_OFF) — after OrphanPunctuation.
						// A run of typed «- » lines becomes a <ul> (ListsAndRuns.TypedDashList; body_region.typed_dash_list; env
						// TYPEDUL_OFF) — beside TypedNumberList, before the adjacent-list join.
						const deEmoji = (seg) => ListsAndRuns.MergeAdjacentLists(ListsAndRuns.LoneListNumbers(ListsAndRuns.TypedDashList(ListsAndRuns.TypedNumberList(ListsAndRuns.TemplateHintLine(ListsAndRuns.OrphanPunctuation(ListsAndRuns.EmojiStrip(seg, () =>
							NotesAndComments.redFlag(
								DataService.Data.InputDocRules?.emoji_strip?.disclosure ?? "",
								run, "diagnostic"))))))));
						// an empty bullet, a writer's tag typed in black, a bullet typed before a paragraph (ListsAndRuns.StrayMarks; body_region.stray_marks)
						tidied = ListsAndRuns.StrayMarks(tidied);
						const ai = tidied.indexOf("<div class=\"acks");
						// KB constraint 92 / CL-0093: every CJK run takes its language-font class
						// (ListsAndRuns.LanguageFontWrap; data body_region.language_fonts; env LANGFONT_OFF) —
						// after the link-text pass, the pre-acks slice only (the gold's acks credits stay bare).
						const langWrap = (seg) => ListsAndRuns.LanguageFontWrap(ListsAndRuns.LinkTextDisplay(seg), run);
						// A level 3–4 Maths module's typed fractions become MathML (ListsAndRuns.TypedFractions;
						// data Input_Doc_Rules.math.typed_fractions; env TYPEDFRAC_OFF) — the pre-acks slice, after every
						// other text pass, before the equation sentinels are swapped.
						const preFrac = ai < 0 ? langWrap(deEmoji(tidied)) : langWrap(deEmoji(tidied.slice(0, ai)));
						const fracd = ListsAndRuns.TypedFractions(preFrac, run);
						const passed = ai < 0 ? fracd : fracd + tidied.slice(ai);
						// The equation sentinels become their MathML LAST, after every
						// text pass (none of them may touch the markup), and a page that now carries a <math>
						// gains the mathJax body class (the gold's per-page form). Data Input_Doc_Rules.math.
						const _mathCfg = DataService.Data.InputDocRules?.math;
						let withMath = DocxExtractor.MathReplace(passed);
						if (_mathCfg && _mathCfg.enabled !== false && (withMath !== passed || fracd !== preFrac) && /<math\b/.test(withMath)) {
							const tok = _mathCfg.body_class_token || "mathJax";
							withMath = withMath.replace(/<body class="([^"]*)"/, (m, cls) =>
								new RegExp("(^|\\s)" + tok + "(\\s|$)").test(cls) ? m : "<body class=\"" + cls + " " + tok + "\"");
						}
						// The superscript / subscript sentinels become <sup> / <sub> (the
						// whole-phrase guard inside); data Input_Doc_Rules.formatting_markers.vert_align; env VERTALIGN_OFF.
						withMath = DocxExtractor.VertReplace(withMath, false, DataService.Data.InputDocRules?.formatting_markers?.vert_align);
						// the template's two-language success-criteria title is the English title alone outside two-language
						// pages (menu.success_title_half; env SUCCESSTITLE_OFF)
						const stH = DataService.Data.EmitTemplates.menu?.success_title_half;
						if (stH && stH.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[stH.env ?? "SUCCESSTITLE_OFF"])
							&& !new RegExp(stH.two_language_pattern).test(withMath))
							withMath = withMath.replace(new RegExp(stH.pattern, "g"), "$1");
						// the same join for links side by side outside the lesson text, in the module menu
						// (body_region.join_same_link.whole_page; env MENULINKJOIN_OFF)
						const jl = DataService.Data.EmitTemplates.body_region?.join_same_link;
						const jlw = jl?.whole_page;
						if (jlw && jlw.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[jlw.env ?? "MENULINKJOIN_OFF"])) {
							const re = new RegExp(jl.pattern, "g"); let prev;
							do { prev = withMath; withMath = withMath.replace(re, (m, attrs, a, sep, b) => `<a ${attrs}>${a}${sep}${b}</a>`); } while (withMath !== prev);
						}
						// The writer's in-sentence underline sentinels become <u> (plain inside headings, attributes and the
						// <title>); data Input_Doc_Rules.formatting_markers.underline; env UNDERLINE_OFF (no sentinels are made).
						withMath = DocxExtractor.UnderReplace(withMath, false, DataService.Data.InputDocRules?.formatting_markers?.underline);
						withMath = DocxExtractor.AudioExampleRows(withMath);   // audio_example_rows; env AUDIOROWS_OFF
						withMath = ListsAndRuns.PhraseTriggerLeft(withMath);   // a title's hover phrase (info_trigger_inline.phrase_before; env TRIGPHRASE_OFF)
						withMath = DocxExtractor.HintReplace(withMath);   // red_runs.inline_hint; env HINTSENTENCE_OFF
						withMath = DocxExtractor.ColourReplace(withMath);   // a word the writer gave a colour (red_runs.word_colours; env WORDCOLOUR_OFF)
						// KB c52: every derivable iStock image alt, LAST (MediaBuilder.FillWidgetAlts;
						// data elements.image_attrs.widget_alt_postpass; env WIDGETALT_OFF).
						// KB constraint 102: every infoTrigger's hover text cased and stopped by its length (ListsAndRuns.InfoTextCase;
						// data elements.info_trigger_text_case; env INFOCASE_OFF) — after every text pass, before the widget alts.
						// KB constraint 106: a mention of one of this module's own lessons follows the page's new number (ListsAndRuns.LessonReferences;
						// data page_split_rules.lesson_numbering.references; env LESSONREF_OFF) — text outside tags, comments, notes and the acknowledgements.
						return ListsAndRuns.AudioOptionName(MediaBuilder.FillWidgetAlts(ListsAndRuns.InfoTextCase(ListsAndRuns.LessonReferences(withMath, run), run), run));
					})()),
				kind: "page",
			});
		});

		// ---- [8] the interactives manifest -----------------------------------
		// filenames are known now, so manifest entries can point at them
		run.interactives.forEach((b) => {
			const pageIndex = run.pages.indexOf(b.page);
			b.targetFile = run.outputs[pageIndex]?.filename ?? run.outputs[0]?.filename;
		});
		run.outputs.push({
			filename: ManifestBuilder.FileName(run),
			content: ListsAndRuns.LessonReferencesHandoff(ManifestBuilder.AsHtml(DocxExtractor.HintReplace(DocxExtractor.ColourReplace(DocxExtractor.UnderReplace(DocxExtractor.VertReplace(DocxExtractor.MathReplace(ManifestBuilder.Build(run)), true), true), true), true), run), run),   // equation sentinels → MathML in the hand-off too; sup / sub and underline sentinels stripped to plain text
			kind: "manifest",
		});

		PageAssembler.#sentencesInNoFile(run);   // NOWHERENOTE_OFF

		// ---- the writer's pasted pictures (Input_Doc_Rules.pasted_pictures) -------
		// their files, after the pages and the manifest (the manifest indexes the outputs by page position)
		MediaBuilder.ShipAdmittedPictures(run);

		// ---- the distilled reference template --------------------------------
		// When the person uploaded reference HTML pages at conversion time (see
		// ModuleResolver.PrepareRun's reference-module block), the mined
		// structural profile ships as its own JSON output — the file needed
		// to add that reference module to PageForge's templated modules.
		// Named after the REFERENCE module's code (that's what the file
		// describes), falling back to this module's code when the uploaded
		// pages carried no recognisable code in their filenames.
		if (run.referenceDistilled?.file) {
			const refName = run.referenceDistilled.referenceCode ?? code;
			run.outputs.push({
				filename: `${refName}_reference-template.json`,
				content: JSON.stringify(run.referenceDistilled.file, null, "\t") + "\n",
				kind: "reference-template",
			});
		}
	};

	/**
	 * A SENTENCE OF THE WRITER'S IN NONE OF THE FILES. After every page and the hand-off page are written, each paragraph and table
	 * cell of a page's text is read against all of them; a whole sentence found in none is named in one red note on its page, after the
	 * place the text before it stands. The quiz content that goes to the MTK quiz tool is left out on purpose and is not named.
	 * Data interactive_placeholder.built_left_out.nowhere; env NOWHERENOTE_OFF.
	 */
	static #sentencesInNoFile(run) {
		const blo = DataService.Data.EmitTemplates.interactive_placeholder?.built_left_out, c = blo?.nowhere;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "NOWHERENOTE_OFF"])) return;
		const tight = (s) => ContentConverter.TightText(s), media = new Set(blo.sentences?.media_tags ?? []), skip = new RegExp(c.skip, "i");
		const all = run.outputs.filter((o) => o.kind === "page" || o.kind === "manifest").map((o) => ContentConverter.ShownText(o.content)).concat((run._passages ?? []).map((h) => ContentConverter.ShownText(h))).join(" ");
		// an address counts as used by its picture's, film's or file's own number (built_left_out.address_keys)
		// a picture that only its acknowledgement names is on no page (built_left_out.nowhere.acks; env NOWHEREACKS_OFF)
		const off = (f, env) => !f || f.enabled === false || (typeof process !== "undefined" && process.env && process.env[f.env ?? env]);
		const used = off(c.acks, "NOWHEREACKS_OFF") ? (s) => s : (s) => s.replace(new RegExp(c.acks.block, "g"), "").replace(new RegExp(c.acks.comment, "g"), "");
		const raw = run.outputs.filter((o) => o.kind === "page" || o.kind === "manifest").map((o) => used(String(o.content))).join("\n"), rawPlain = raw.normalize("NFD").replace(/[\u0300-\u036f]/g, ""), paper = new RegExp(blo.paper_pattern, "i"), seenAt = new Set();
		const lostLinks = (block) => {
			const text = String(block.text ?? ""), out = [];
			const links = [...(block.links ?? []), ...(block.rowLinks ?? []).flat(2), ...(text.match(/https?:\/\/[^\s"\]<>|*]+/g) ?? []).map((target) => ({ target, text: "" }))];
			for (const l of links) {
				const url = String(l?.target ?? "").replace(off(c.acks, "NOWHEREACKS_OFF") ? /$^/ : /[\u{1f534}\]].*$/u, "").replace(/[).,_]+$/, "");
				let key = "";
				for (const p of blo.address_keys ?? []) { const m = new RegExp(p, "i").exec(url); if (m) { key = m[1]; break; } }
				// a picture named from its address's own words («young-man-denim-shirt-pondering-600w-265») stands on the page without its number
				const last = off(c.acks, "NOWHEREACKS_OFF") ? "" : url.split(/[?#]/)[0].split("/").pop().replace(/\.\w{3,4}$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, c.acks.name_chars);
				if (last.length >= c.acks.name_chars && raw.toLowerCase().includes(`text=${last}`)) continue;
				if (!key || seenAt.has(key) || raw.includes(key) || paper.test(`${l.text ?? ""} ${url}`)) continue;
				const words = String(l.text ?? "").replace(/\s+/g, " ").replace(/\s*-\s*(?:download image now|istock).*$/i, "").trim();
				// a staff picture is asked for by its name where its placeholder stands
				const slug = words.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\.\w{3,4}$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
				if (new RegExp(c.picture_address, "i").test(url) && slug && (rawPlain.includes(`images/${slug}`) || (slug.length > 5 && all.includes(tight(words)) && !(block._list && words.split(/\s+/).length < 4 && !/[\d_]|\.\w{3,4}$/.test(words))))) continue;
				if (blo.gapped && /\.(?:docx?|pdf|pptx?|xlsx?)$/i.test(words) && raw.includes(`href="docs/${words}"`)) continue;
				seenAt.add(key);
				out.push(words && !/^https?:/.test(words) && (/[\p{L}\p{N}]/u.test(words) || off(c.acks, "NOWHEREACKS_OFF")) ? `${words}: ${url}` : url);
			}
			return out;
		};
		// «He [wāhi] ake te [mahi] i te …»: a line whose gap words the page shows between its own is on it (built_left_out.gapped)
		let spaced = null;
		const gapped = (say) => {
			if (!blo.gapped) return false;
			const w = ContentConverter.CaptureFold(say).split(" ").filter(Boolean);
			if (w.length < 4 || w.length > 40) return false;
			spaced = spaced ?? ContentConverter.CaptureFold(raw);
			return new RegExp(`(?:^| )${w.join("(?: [a-z0-9]+){0,3} ")}(?: |$)`).test(spaced);
		};
		const ml = off(c.media_list, "MEDIALEFT_OFF") || !(run.mediaItems ?? []).length ? null : c.media_list;
		const mediaPage = ml ? (run.pages ?? []).findIndex((x, k) => run.outputs[k]?.kind === "page") : -1;
		const order = (run.pages ?? []).map((x, k) => k).filter((k) => k !== mediaPage).concat(mediaPage >= 0 ? [mediaPage] : []);   // the overview last: it asks for what every page left
		order.forEach((i) => {
			const page = run.pages[i], out = run.outputs[i];
			if (!out || out.kind !== "page") return;
			const items = page.items ?? [], blocks = new Map(), quiz = /\bmtk\s*-?\s*quiz/i, noText = new RegExp(c.skip_text, "i"), asks = new RegExp(c.questions, "i"), told = new Set();
			let inQuiz = false;   // from the quiz's own marker to the next activity, section or page: the quiz tool's content
			for (const it of items) {
				const p = it?.type === "tag" ? it.parse?.primary : null, tags = it?.type === "tag" ? (it.parse?.tags ?? []) : [];
				if (tags.some((t) => t.tag === "mtk quiz") || (it?.type === "tag" && asks.test(ContentConverter.PlainRed(it.text)))) inQuiz = true;
				else if (p && (["CONTAINER_CLOSE", "PAGE_BOUNDARY", "SECTION_MARKER"].includes(p.directive) || /^h[1-4]$/.test(p.tag ?? "") || tags.some((t) => t.tag === "activity" && t.directive === "CONTAINER_OPEN"))) inQuiz = false;
				if (!it?.block) continue;
				const b = blocks.get(it.block) ?? { film: false, quiz: false, skip: false };
				if (it.type === "tag" && media.has(String(it.parse?.primary?.tag ?? ""))) b.film = true;
				if (inQuiz || it._quizOnly || it.consumedBy === "mtk-quiz-omit" || (it.block.kind === "table" && quiz.test(String(it.block.text ?? "")))) b.quiz = true;
				if (it.type === "tag" && skip.test(String(it.text ?? ""))) b.skip = true;
				blocks.set(it.block, b);
			}
			const lines = out.content.split("\n"), flat = lines.map(tight), end = lines.findIndex((l) => /<div id="footer"|<div class="acks/.test(l));
			const groups = new Map();
			const top = Math.max(0, lines.findIndex((l) => /<div id="body"/.test(l)));
			let anchor = -1;
			for (const [block, b] of blocks) {
				const cells = block.kind === "table" ? (block.rows ?? []).flat() : [block.text];
				for (const cell of cells) {
					const clean = String(cell ?? "").replace(/[\uE000-\uE0FF]/g, "");
					if (!b.quiz && !b.skip) for (const say of ContentConverter.UnshownSentences(clean, all, b.film)) if (!noText.test(say) && !run._pictureNames?.has(ContentConverter.TightText(say)) && !told.has(say) && !gapped(say) && told.add(say)) groups.set(anchor, [...(groups.get(anchor) ?? []), say]);
					for (const s of clean.replace(/\u{1f534}\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}/gu, "\n").split("\n").reverse()) {
						const k = tight(s.replace(/[<>]/g, " "));
						if (k.length < 12) continue;
						const at = flat.findIndex((l, n) => n > Math.max(top, anchor - 40) && (end < 0 || n < end) && l.includes(k.slice(0, 60)));
						if (at >= 0) { anchor = at; break; }
					}
				}
				if (c.addresses !== false && !b.quiz && !b.skip) for (const u of lostLinks(block)) groups.set(anchor, [...(groups.get(anchor) ?? []), { url: u }]);
			}
			// THE MEDIA LIST'S OWN PICTURES THAT NO PAGE USES, asked for at the end of the overview once every page has been read
			// (built_left_out.nowhere.media_list; env MEDIALEFT_OFF)
			if (i === mediaPage) {
				const kinds = new RegExp(ml.kinds, "i"), list = [];
				for (const m of run.mediaItems) if (m?.url && (m._ownDrive || kinds.test(`${m.itemType} ${m.description}`))) for (const u of lostLinks({ _list: true, text: String(m.rowText ?? ""), links: [...((m.links ?? []).length > 1 ? m.links : []), { target: m.url, text: m.description }] })) list.push(`${m.wtPage ? `page ${m.wtPage}, ` : ""}${u}`);
				if (list.length) groups.set("media", list);
			}
			const depth = (l) => /^\t*/.exec(l)[0].length, puts = [];
			for (const [place, says] of groups) {
				const from = place === "media" ? -1 : place;
				// the page's own column round the place: its outermost, so the note stands inside no box or set
				let open = -1;
				for (let n = Math.max(from, 0), d = Infinity; n >= 0; n--) { const w = depth(lines[n]); if (w < d && lines[n].trim()) { d = w; if (/^\t*<div class="col-/.test(lines[n])) open = n; } }
				let at = -1;
				if (from >= 0 && open >= 0) at = lines.findIndex((l, n) => n > from && depth(l) === depth(lines[open]) && /^\t*<\/div>/.test(l));
				if (at < 0) { for (let n = (end < 0 ? lines.length : end) - 1; n >= 0; n--) if (/^\t*<div class="col-/.test(lines[n])) { let m = n; for (let q = n, d = depth(lines[n]); q >= 0; q--) if (depth(lines[q]) < d) { d = depth(lines[q]); if (/^\t*<div class="col-/.test(lines[q])) m = q; } at = lines.findIndex((l, q) => q > m && depth(l) === depth(lines[m]) && /^\t*<\/div>/.test(l)); break; } }
				if (at < 0) continue;
				const note = place === "media" ? NotesAndComments.redFlag(Utils.FillTemplate(ml.note, { list: says.map((s) => `\uE1F2${s}`).join("") }), run, "cs").replace(/\s*\uE1F2/g, "<br />") : NotesAndComments.redFlag(Utils.FillTemplate(c.note, { list: [...new Set(says)].map((s) => (s.url ? s.url : `«${s}»`)).join("; ") }), run, "cs");
				puts.push([at, "\t".repeat(depth(lines[at]) + 1) + String(note).trim()]);
			}
			// (notes for one place stay in the writer's order)
			for (const [at, line] of puts.map((x, k) => [...x, k]).sort((a, b) => b[0] - a[0] || b[2] - a[2])) lines.splice(at, 0, line);
			if (puts.length) out.content = lines.join("\n");
		});
	}

	/**
	 * The module's own title from the front matter, for a [TITLE BAR] that holds only
	 * placeholder text (or nothing). Two fields can carry it: the Module code value's
	 * words after the code token ("ENGC302 Email Me | Īmēra Mai"; a "|" splits English |
	 * Te Reo), and the Subject when the Course is a programme banner (data pattern) rather
	 * than a title. A value with no space, or nothing left after the code, is not a title.
	 * Data header.title_split.placeholder_title_rule.front_matter_titles; env FMTITLE_OFF.
	 *
	 * @param {ConversionRun} run - the run whose metadata holds the front-matter fields
	 * @returns {{parts: string[], src: string}|null} the title halves and their source
	 */
	static #frontMatterTitle(run) {
		const cfg = DataService.Data.EmitTemplates.header?.title_split?.placeholder_title_rule?.front_matter_titles;
		if (!cfg || cfg.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "FMTITLE_OFF"])) return null;
		const md = run.metadata ?? {};
		const tidy = (s) => String(s ?? "").replace(/\u{1f534}/gu, "").replace(/\*+/g, "").replace(/\s+/g, " ").trim();
		const isTitle = (s) => /\s/.test(s) && /[A-Za-zÀ-ſ]{3}/.test(s);
		if (cfg.module_code_field && md.moduleCode) {
			const rest = tidy(tidy(md.moduleCode).replace(new RegExp(cfg.code_token ?? "^\\s*[A-Za-z]{2,8}\\d{2,5}\\s*"), ""));
			if (isTitle(rest)) {
				const parts = rest.split(/\s*\|\s*/).map(tidy).filter(Boolean).slice(0, 2);
				if (parts.length) return { parts, src: "Module code" };
			}
		}
		if (cfg.subject_when_course && md.subject && new RegExp(cfg.subject_when_course, "i").test(tidy(md.course))) {
			const subj = tidy(md.subject);
			if (isTitle(subj)) return { parts: [subj], src: "Subject" };
		}
		return null;
	}

	/**
	 * Decides whether a LONE [TITLE BAR] title — the Writers Template gave only one
	 * title, with no separate Te Reo half — is written in Te Reo Māori (in which case
	 * the Course-backup logic above should promote it into the Te Reo title slot), or
	 * whether it is actually English (in which case it IS the English title and
	 * should ship alone, with no Te Reo title invented).
	 *
	 * HOW: Te Reo Māori uses only the letters a e h i k m n o p r t u w (plus the
	 * macrons ā ē ī ō ū) and the ng/wh digraphs — it NEVER uses b c d f j l q s v x y
	 * z. So a title containing any of those non-Māori letters must be English.
	 *
	 * WHY THIS GUARD EXISTS: see the caller's comment above for two real modules
	 * (ENGC102, ENGS302) whose English titles were once wrongly promoted into the Te
	 * Reo slot before this check was added.
	 *
	 * @param {string} title - the lone WT title text to classify
	 * @returns {boolean} true when the title should be treated as Te Reo Māori; also
	 *   true when the guard itself is switched off (via the data flag or env
	 *   LONETITLE_OFF), which preserves the original always-promote behavior from
	 *   before this guard existed
	 */
	static #loneTitleIsTeReo(title) {
		const cfg = DataService.Data.EmitTemplates.header?.title_split?.lone_title_maori_guard;
		const on = (cfg?.enabled !== false)
			&& !(typeof process !== "undefined" && process.env && process.env.LONETITLE_OFF);
		if (!on) return true;                          // guard off → original (always promote)
		const nonMaori = new RegExp(cfg?.non_maori_letters ?? "[bcdfjlqsvxyz]", "i");
		return !nonMaori.test(String(title ?? ""));    // no non-Māori letter → Te Reo
	}
}

// Node module export; browsers ignore it.
if (typeof module !== "undefined") module.exports = { PageAssembler };
