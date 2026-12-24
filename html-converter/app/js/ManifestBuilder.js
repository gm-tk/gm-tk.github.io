/**
 * ManifestBuilder.js
 * ===========================================================================
 * WHAT THIS FILE DOES:
 * Produces {MODULE_CODE}_interactives.txt — the reference document that
 * catalogues every captured interactive so the later build phase can
 * construct each one and insert it into the exact file and position
 * WITHOUT re-reading the HTML output.
 *
 * FORMAT HERITAGE:
 * The v1-proven reference document format from
 * 00-PageForge/PageForge Phases/phase4_message.md — format only, no code
 * reuse. The 13 data-pattern names + the tier rule live in
 * Manifest_Patterns.json (Phase 1 keeps the tier field for later phases;
 * ALL interactives are placeholder-only in Phase 1).
 *
 * ANSWER-KEY NOTE:
 * The manifest deliberately CONTAINS the captured data (including answer
 * marks) — it is a developer-only working file that never ships inside a
 * module page. The placeholder HTML carries no answer-bearing comments.
 * ===========================================================================
 */

class ManifestBuilder {

	/**
	 * Builds the complete manifest text for a run.
	 *
	 * @param {ConversionRun} run - interactives + outputs already assembled
	 * @returns {string} plain text document
	 */
	/**
	 * The hand-off file's name: the web-page form ({CODE}_interactives.html) unless that form is off.
	 * Data output_naming.manifest_file / manifest_file_html and interactive_placeholder.extract.html_file; env INTHTML_OFF.
	 * @param {ConversionRun} run
	 * @returns {string}
	 */
	static FileName(run) {
		const naming = DataService.Data.EmitTemplates.output_naming ?? {};
		const code = run?.moduleCode ?? "MODULE";
		return Utils.FillTemplate(ManifestBuilder.HtmlForm() ? (naming.manifest_file_html ?? "{code}_interactives.html")
			: (naming.manifest_file ?? "{code}_interactives.txt"), { code });
	}

	/** The web-page form's settings, or null when it is off. */
	static HtmlForm() {
		const h = DataService.Data.EmitTemplates.interactive_placeholder?.extract?.html_file;
		if (!h || h.enabled === false || !h.page
			|| (typeof process !== "undefined" && process.env && process.env[h.env ?? "INTHTML_OFF"])) return null;
		return h;
	}

	/**
	 * The hand-off text as a web page: the same lines, HTML-escaped inside <pre> — nothing reworded or reordered. Each
	 * «INTERACTIVE n of N» block is one <section> whose id is its reference code (the page placeholders link to it); any
	 * other reference-code line gets an anchor of its own. Each section shows a preview first — the block's content drawn
	 * as the writer typed it, for reading only — and keeps the raw text in a <pre> behind a toggle; the raw text is the
	 * hand-off, the preview never is.
	 * @param {string} text - the finished hand-off text
	 * @param {ConversionRun} run
	 * @returns {string} the page, or the text unchanged when the web-page form is off
	 */
	static AsHtml(text, run) {
		const h = ManifestBuilder.HtmlForm();
		if (!h) return text;
		const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
		const refOf = (l) => /^REFERENCE CODE:\s+(\S+)/.exec(l)?.[1] ?? null;
		const sections = [[]];
		for (const line of String(text).split("\n")) {
			if (/^INTERACTIVE \d+ of \d+\s*$/.test(line)) sections.push([]);
			sections[sections.length - 1].push(line);
		}
		// the preview: the block's «Content:» lines drawn the way the writer typed them — red words red, bold bold, a table as
		// a table — for READING only; the build reads the raw text in the <pre> under it, which is never altered
		const attr = (v) => esc(v).replace(/"/g, "&quot;");
		const inline = (v) => esc(v)
			.replace(/\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu, '<span class="red">$1</span>')
			.replace(/\[LINK: ([^\]\s]+)\]/g, (m, u) => `<a href="${u.replace(/"/g, "&quot;")}" target="_blank">[link]</a>`)
			.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
			.replace(/__([^_]+)__/g, "<u>$1</u>");
		const preview = (lines) => {
			const at = lines.findIndex((l) => /^Content:\s*$/.test(l));
			if (at < 0) return "";
			const out = [];
			let rows = null;
			for (const l of lines.slice(at + 1)) {
				if (/^┌─── TABLE ───/.test(l)) { rows = []; continue; }
				if (/^└─── END TABLE ───/.test(l)) {
					if (rows) out.push("<table>\n" + rows.map((r) => "<tr>" + r.map((c) => `<td>${c.split(" / ").map(inline).join("<br>")}</td>`).join("") + "</tr>").join("\n") + "\n</table>");
					rows = null; continue;
				}
				if (rows) { rows.push(l.replace(/^│ ?/, "").split(" ║ ")); continue; }
				if (!l.trim() || /^-{5,}\s*$/.test(l)) continue;
				out.push(`<p>${inline(l)}</p>`);
			}
			return out.join("\n");
		};
		const meta = (lines, key) => (lines.map((l) => new RegExp("^" + key + ":\\s*(.+)$").exec(l)?.[1]).find(Boolean) ?? "").trim();
		const body = sections.map((lines, i) => {
			const own = i === 0 ? null : lines.map(refOf).find(Boolean) ?? null;
			const pre = lines.map((l) => { const r = refOf(l); return (r && r !== own ? `<a id="${esc(r)}"></a>` : "") + esc(l); }).join("\n");
			if (i === 0) return `<pre>${pre}</pre>`;
			const view = h.preview === false ? "" : preview(lines);
			const facts = [meta(lines, "Type"), meta(lines, "Activity") && `Activity ${meta(lines, "Activity")}`, meta(lines, "File")].filter(Boolean).map(esc).join(" · ");
			return `<section${own ? ` id="${attr(own)}"` : ""}>\n<h2>${esc(own ?? lines[0])}</h2>\n`
				+ (facts ? `<p class="facts">${facts}</p>\n` : "")
				+ (view ? `<div class="preview">\n${view}\n</div>\n` : "")
				+ `<details${view ? "" : " open"}>\n<summary>${esc(h.raw_label ?? "Raw parsed content")}</summary>\n<pre>${pre}</pre>\n</details>\n</section>`;
		}).join("\n");
		const title = esc(Utils.FillTemplate(h.title ?? "{code} interactives", { code: run?.moduleCode ?? "MODULE" }));
		return h.page.split("{title}").join(title).split("{body}").join(body);
	}

	/** The rule for the module's own tabs (interactive_placeholder.module_menu_tabs; env MENUTABS_OFF), or null. */
	static #menuTabs() {
		const c = DataService.Data.EmitTemplates.interactive_placeholder?.module_menu_tabs;
		return !c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env]) ? null : c;
	}

	/** «[Side tabs]» with only short titles under it: the module's lesson menu. */
	static IsLessonMenu(bundle, it) {
		const c = this.#menuTabs(), all = bundle?.memberItems ?? [], ms = /^h[1-6]$/.test(all.at(-1)?.parse?.primary?.tag ?? "") ? all.slice(0, -1) : all;
		if (!c || bundle.type !== "tabs" || (bundle.tables ?? []).length || ms.some((m) => m?.type === "table")) return false;
		if (!new RegExp(c.side_tabs_pattern, "i").test([it?.text, ...ms.slice(0, 1).map((m) => m?.text)].join(" "))) return false;
		const lines = ms.flatMap((m) => String((m?.type === "black" ? m.text : m?.blackAfter) ?? "").split("\n")).map((x) => x.trim()).filter(Boolean);
		return lines.length >= 2 && lines.every((x) => x.split(/\s+/).length <= c.max_title_words && !/https?:/i.test(x))
			&& ms.every((m) => m?.type !== "tag" || !m.parse?.primary || ["tabs", "tab", "tab n"].includes(m.parse.primary.tag) || /^\W*(?:side\s*)?tabs?\b/i.test(String(m.text ?? "")));
	}

	/** Does the overview page already show this set of tabs' words? */
	static #onOverview(b, page, c) {
		if (b.type !== "tabs" || !b.page?.isOverview) return false;
		const plain = (s) => String(s ?? "").replace(/<[^>]+>/g, " ").replace(/&#39;/g, "'").replace(/[^\p{L}\p{N}]+/gu, " ").toLowerCase().trim();
		const hay = ` ${plain(page)} `;
		const ls = (b.memberItems ?? []).flatMap((m) => String((m?.type === "black" ? m.text : m?.blackAfter) ?? "").split("\n")).map(plain).filter((x) => x.split(" ").length >= 3);
		return ls.length >= 2 && ls.filter((x) => hay.includes(` ${x} `)).length / ls.length >= c.on_page_share;
	}

	static Build(run) {
		const patterns = DataService.Data.ManifestPatterns;
		const code = run.moduleCode ?? "MODULE";
		const list = run.interactives;

		const tier1 = list.filter((b) => patterns.tiers.tier_1_types.includes(b.type));
		const files = [...new Set(run.outputs.filter((o) => o.kind === "page").map((o) => o.filename))];

		// This txt file is a HAND-OFF WORKLIST for the developer who still has to build the
		// un-built interactives by hand: an interactive the converter already BUILT into the
		// generated HTML is not outstanding work, so by default its entry is OMITTED from the
		// list and the remaining entries are renumbered over the un-built ones only. The
		// summary header still reports BOTH counts (built + un-built) so nothing is hidden,
		// and its NOTE lines are rewritten to describe whichever mode is active; the per-entry
		// "Status:" line is dropped in this mode (every listed entry is un-built by
		// construction, so the line would be redundant). Data flag
		// interactive_placeholder.manifest_unbuilt_only controls this; env MANIFESTALL_OFF
		// switches back to listing every interactive, built and un-built alike, with the
		// Status line restored.
		const unbuiltOnly = (DataService.Data.EmitTemplates.interactive_placeholder?.manifest_unbuilt_only?.enabled !== false)
			&& !(typeof process !== "undefined" && process.env && process.env.MANIFESTALL_OFF);
		const mt = this.#menuTabs(), pagesHtml = new Map(run.outputs.filter((o) => o.kind === "page").map((o) => [o.filename, String(o.content ?? "")]));
		const noBox = (b) => !!mt && !b.built && ![...pagesHtml.values()].some((h) => h.includes(`data-cv2-index="${b.index}"`));
		const menu = new Set(list.filter((b) => b._lessonMenu || b._plainActivity || (noBox(b) && this.#onOverview(b, pagesHtml.get(b.targetFile), mt))));
		const shown = (unbuiltOnly ? list.filter((b) => !b.built) : list).filter((b) => !menu.has(b));

		// RAW-VERBATIM mode. When on, an un-built entry keeps
		// only its minimal header (File / Placeholder marker / Activity / Type,
		// plus the extract reference code when in extract mode) and then a single
		// "Content:" block that reproduces the writer's source blocks EXACTLY —
		// sentinels, [tags], ** and all — with any captured table rendered inline
		// as its raw ASCII box. It DROPS the Modifier / Tier / Data Pattern /
		// Position / Activity Heading / Writer Instructions / Associated Media /
		// Red Flags sections for the un-built entry (type + anchor + raw
		// content only). Data flag interactive_placeholder.manifest_raw_verbatim
		// controls it; env MANIFESTRAW_OFF gives the processed form instead.
		// Only affects the un-built worklist (built entries are already omitted).
		const rawVerbatim = (DataService.Data.EmitTemplates.interactive_placeholder?.manifest_raw_verbatim?.enabled !== false)
			&& !(typeof process !== "undefined" && process.env && process.env.MANIFESTRAW_OFF);

		const out = [];
		out.push("=====================================");
		out.push(`INTERACTIVE REFERENCE — ${code}`);
		out.push("Generated by HTML Generator V2 (Phase 1)");
		out.push("=====================================");
		out.push("");
		// how many the converter BUILT automatically this run vs left as a
		// placeholder for manual development (b.built is set by ContentConverter
		// when InteractiveBuilder produced the real widget).
		const builtCount = list.filter((b) => b.built).length;
		const unbuiltCount = list.length - builtCount;
		out.push(`TOTAL INTERACTIVES: ${list.length}`);
		out.push(`  Tier 1 (simple static structures): ${tier1.length} — ${patterns.tiers.tier_1_types.join(", ")}`);
		out.push(`  Tier 2 (requires full build): ${list.length - tier1.length}`);
		out.push(`  BUILT AUTOMATICALLY this run: ${builtCount}  (no work needed — shipped live)`);
		out.push(`  STILL UN-BUILT (placeholders to develop): ${unbuiltCount}`);
		if (unbuiltOnly) {
			out.push(`  NOTE: this file is the hand-off WORKLIST — it lists ONLY the ${unbuiltCount} un-built`);
			out.push(`  placeholder(s); the ${builtCount} BUILT interactive(s) are already live in the HTML and are omitted.`);
		} else {
			out.push(`  NOTE: entries marked "Status: BUILT" are already live on the page;`);
			out.push(`  entries marked "Status: un-built placeholder" await manual development.`);
		}
		if (menu.size) out.push(Utils.FillTemplate(mt.left_out, { n: menu.size }));
		out.push(`FILES: ${files.join(", ")}`);
		// EXTRACT mode (the Phase-1 hand-off workflow) is a special conversion mode in which
		// the generated HTML page OMITS the un-built interactives entirely and marks each spot
		// with a short reference code instead of a placeholder box. When that mode is active,
		// announce it here so the reader knows the reference codes appearing in the blocks
		// below are the SAME codes actually live in the HTML — a real cross-reference, not
		// decoration. Gated on run.interactiveMode so the default "inline" manifest (the
		// normal placeholder-in-page workflow) is unaffected.
		const ex = DataService.Data.EmitTemplates.interactive_placeholder?.extract;
		const extractMode = run.interactiveMode === "extract" && !!ex;
		if (extractMode) {
			out.push("");
			// The collapsible hand-off is the default: the raw
			// content IS on the page (collapsed inside the reference box), so the
			// banner wording comes from collapse.manifest_banner. The bare-marker
			// extract (INTEXTRACT_ON + INTCOLLAPSE_OFF) keeps its own wording.
			const collapseOn = ex.collapse && ex.collapse.enabled !== false
				&& !(typeof process !== "undefined" && process.env && process.env.INTCOLLAPSE_OFF);
			// the quiet placeholder shows no raw content on the page, and its banner says so
			const quietBanner = InteractiveBuilder.QuietMarkerConfig()?.manifest_banner;
			out.push(quietBanner || (collapseOn && ex.collapse.manifest_banner ? ex.collapse.manifest_banner : ex.manifest_banner));
		}
		out.push("");
		out.push("=====================================");

		shown.forEach((b, idx) => {
			// RAW mode applies to an UN-BUILT entry only: it keeps the minimal
			// header + a single raw Content block. A BUILT entry (only present
			// when MANIFESTALL_OFF lists everything) keeps the full processed form.
			const raw = rawVerbatim && !b.built;

			out.push("");
			out.push(`INTERACTIVE ${idx + 1} of ${shown.length}`);
			out.push("-------------------------------------");
			// In EXTRACT mode, an un-built box carries a unique reference code (b.extractRef,
			// assigned by ContentConverter when it decides the widget can't be built). Head
			// this block with that SAME code so the .txt file and the HTML page cross-reference
			// 1:1 — the developer can search the page for the code and land on the exact spot.
			if (extractMode && b.extractRef) {
				out.push(Utils.FillTemplate(ex.manifest_heading, { label: b.extractLabel }));
				out.push(Utils.FillTemplate(ex.manifest_heading_hint, { file: b.targetFile }));
				out.push("");
			}
			out.push(`File: ${b.targetFile}`);
			out.push(noBox(b) ? mt.no_box : `Placeholder marker: data-cv2-index="${b.index}" (the placeholder div to replace)`);
			out.push(`Activity: ${b.activityId ?? "(none — inline component)"}`);
			out.push(`Type: ${[b.type, ...(b.extraTypes ?? [])].join(" + ")}`);

			// RAW-VERBATIM un-built entry: minimal header above + the raw Content
			// stream below, nothing else. See #rawContent for the renderer.
			if (raw) {
				const rawLines = this.#rawContent(b);
				// the capture's own writer requests the entry does not carry yet (an opener's
				// words — `[Interactive] Please create a Venn diagram as shown above.`) lead its Content, in reading order.
				rawLines.unshift(...this.#captureRequests(b, rawLines));
				out.push("");
				out.push("Content:");
				if (rawLines.length) for (const l of rawLines) out.push(l);
				else out.push("  (no captured content)");
				out.push("");
				out.push("-------------------------------------");
				return;
			}

			const pattern = this.#identifyPattern(b, patterns);
			const tier = patterns.tiers.tier_1_types.includes(b.type) ? 1 : patterns.tiers.tier_default;

			out.push(`Modifier: ${b.modifier || "none"}`);
			// BUILT = the converter produced the real widget (no manual work).
			// un-built = an honest placeholder still awaiting development.
			// (unbuilt-only mode drops the line — every listed entry is un-built by construction.)
			if (!unbuiltOnly) out.push(`Status: ${b.built ? "BUILT — live on the page (no manual work needed)" : "un-built placeholder — awaiting development"}`);
			out.push(`Tier: ${tier} — ${tier === 1 ? "simple static structure" : "requires implementation"}`);
			out.push(`Data Pattern: ${pattern.id} — ${pattern.name}`);
			out.push(`Position: ${b.positionContext}`);
			out.push("");
			out.push(`Activity Heading: ${b.headingText || "(none)"}`);

			// ---- captured data ------------------------------------------
			if (b.tables.length) {
				b.tables.forEach((t, ti) => {
					const rows = t.rows ?? [];
					const cols = rows[0]?.length ?? 0;
					out.push("");
					out.push(`Data (Table ${ti + 1} — ${rows.length} rows × ${cols} columns):`);
					rows.forEach((cells, r) => {
						const label = r === 0 ? "Headers" : `Row ${r}`;
						out.push(`  ${label}: ${cells.map((c) => this.#clean(c)).join(" | ")}`);
					});
				});
			}
			// FAITHFUL CONTENT mode. A naive capture that renders each member's blackAfter text
			// (the plain body text that follows a tag, with all markup already stripped) has
			// two problems for a developer reading this hand-off file. (a) It DROPS the
			// writer's red-highlighted words — often the very adjectives an activity is built
			// around ("big, blue" / "stripey" / "cold" / "curious") — because red text is a
			// separate channel from the black body text that blackAfter captures. (b) It STRIPS
			// the bracketed tags themselves (e.g. "[Speech bubble]"), leaving gap-riddled
			// fragments ("There are two" / "fish and lots of" / "fish.") that don't read as
			// real sentences. Instead, render Content from the members' UNIQUE SOURCE BLOCKS —
			// the original WT paragraphs — cleaning ONLY the internal red-text sentinel markers
			// and the "**" bold markers, so the developer sees each line EXACTLY as the writer
			// authored it (brackets, red words, and all), one line per source block, in reading
			// order. This is the maximum-fidelity hand-off: the developer building the widget
			// by hand needs to see everything the writer wrote, not a stripped-down summary.
			// Data flag interactive_placeholder.manifest_faithful_content controls this; env
			// MANIFESTFAITHFUL_OFF reverts to the older blackAfter-only capture described above.
			const faithful = (DataService.Data.EmitTemplates.interactive_placeholder?.manifest_faithful_content?.enabled !== false)
				&& !(typeof process !== "undefined" && process.env && process.env.MANIFESTFAITHFUL_OFF);
			let freeText;
			if (faithful) {
				const seenBlk = new Set();
				freeText = [];
				for (const m of b.memberItems) {
					if (m.type === "table") continue;         // tables render in the Data section above
					const blk = m.block;
					if (blk) {
						if (seenBlk.has(blk)) continue;       // one line per source block, deduped
						seenBlk.add(blk);
						const t = this.#clean(blk.text ?? "");
						if (t) freeText.push(t);
					} else {                                  // synthetic item (no source block) — fall back
						const t = this.#clean(m.type === "black" ? (m.text ?? "") : (m.blackAfter ?? ""));
						if (t) freeText.push(t);
					}
				}
			} else {
				freeText = b.memberItems
					.filter((m) => m.type === "black" || (m.type === "tag" && (m.blackAfter ?? "").trim()))
					.map((m) => this.#clean(m.type === "black" ? m.text : m.blackAfter))
					.filter(Boolean);
			}
			if (!b.built) freeText.unshift(...this.#captureRequests(b, [...freeText, ...(b.instructions ?? [])]));   // the capture's own writer requests (see #captureRequests)
			if (freeText.length) {
				out.push("");
				out.push("Content:");
				for (const t of freeText) out.push(`  ${t}`);
			}

			out.push("");
			out.push("Writer Instructions:");
			if (b.instructions.length) for (const i of b.instructions) out.push(`  - ${this.#clean(i)}`);
			else out.push("  (none)");

			out.push("");
			out.push("Associated Media:");
			if (b.media.length) for (const m of b.media) out.push(`  - ${m.target}`);
			else out.push("  (none)");

			out.push("");
			out.push("Red Flags:");
			if (b.redFlags.length) for (const f of b.redFlags) out.push(`  - ${f}`);
			else out.push("  None");

			out.push("");
			out.push("-------------------------------------");
		});

		// The un-built bilingual tables: each hand-off box BilingualBuilder.UnbuiltBox registered (a table kept raw
		// with no widget tag around it) is listed after the interactives — the page file, the box's reference code,
		// the kind, and the table's rows in the corpus form with the writer's link addresses written in.
		// Data interactive_placeholder.handoff_tables; env HANDOFFTABLE_OFF.
		const htCfg = DataService.Data.EmitTemplates.interactive_placeholder?.handoff_tables;
		const tables = (htCfg && htCfg.enabled !== false && Array.isArray(run.handoffTables)
			&& !(typeof process !== "undefined" && process.env && process.env[htCfg.env || "HANDOFFTABLE_OFF"])) ? run.handoffTables : [];
		if (tables.length) {
			const tm = DataService.Data.InputDocRules?.table_markers ?? { open: "[TABLE]", close: "[/TABLE]", row_prefix: "| ", column_separator: " ║ " };
			const ltc = DataService.Data.EmitTemplates.interactive_placeholder?.manifest_link_targets;
			const lt = (ltc && ltc.enabled !== false
				&& !(typeof process !== "undefined" && process.env && process.env[ltc.env || "HANDOFFLINK_OFF"])) ? ltc : null;
			out.push("");
			out.push("=====================================");
			out.push(Utils.FillTemplate(htCfg.manifest_heading ?? "UN-BUILT BILINGUAL TABLES — {count}", { count: tables.length }));
			out.push("=====================================");
			tables.forEach((t, idx) => {
				const pageIndex = Array.isArray(run.pages) ? run.pages.indexOf(t.page) : -1;
				const file = run.outputs[pageIndex]?.filename ?? run.outputs[0]?.filename;
				const rows = Array.isArray(t.block?.rows) ? t.block.rows : [];
				const text = [tm.open, ...rows.map((cells) => `${tm.row_prefix}${(cells ?? []).join(tm.column_separator)}`), tm.close].join("\n");
				out.push("");
				out.push(`TABLE ${idx + 1} of ${tables.length}`);
				out.push("-------------------------------------");
				out.push(`File: ${file}`);
				out.push(`Box marker: data-cv2-ref="${t.ref}" (the cv2-interactive bilingual-unbuilt box)`);
				out.push(`Kind: ${t.kind}`);
				out.push("");
				out.push("Content:");
				for (const ln of this.#withLinkTargets(text, t.block ?? {}, lt).split("\n")) out.push(ln.replace(/\s+$/, ""));
				out.push("");
				out.push("-------------------------------------");
			});
		}

		// The writer's pasted pictures shipped as files in images/ and placed on no page (Input_Doc_Rules.pasted_pictures.files_only;
		// env PASTEDFILES_OFF): one entry per picture — its file, size, alt text, the Writers Template page and the words it follows.
		// a picture placed under its own source note is on a page after all (files_only.include_after_red.own_picture; env OWNAIPIC_OFF)
		const placed = DocxExtractor.OwnPictures(DataService.Data.InputDocRules.pasted_pictures) ? (run.outputs ?? []).filter((o) => o?.kind === "page").map((o) => o.content).join("") : "";
		const pics = MediaBuilder.PastedFilesList(run).filter((x) => !placed.includes(`src="images/${x.name}"`));
		if (pics.length) {
			const fo = DataService.Data.InputDocRules.pasted_pictures.files_only;
			out.push("");
			out.push("=====================================");
			out.push(Utils.FillTemplate(fo.manifest_heading ?? "PASTED PICTURES — {count} file(s) in images/", { count: pics.length }));
			out.push("=====================================");
			if (fo.manifest_note) out.push(fo.manifest_note);
			pics.forEach((r, idx) => {
				out.push("");
				out.push(`PICTURE ${idx + 1} of ${pics.length}`);
				out.push("-------------------------------------");
				out.push(`File: images/${r.name}`);
				if (r.w && r.h) out.push(`Size: ${r.w} x ${r.h} px`);
				if (r.alt) out.push(`Alt text (from the Word file): ${r.alt}`);
				if (r.where?.page) out.push(`Writers Template page: ${r.where.page}`);
				if (r.where?.after) out.push(`After the writer's text: "${r.where.after}"`);
				if (r.afterRed && fo.include_after_red?.manifest_line) out.push(fo.include_after_red.manifest_line);
				out.push("-------------------------------------");
			});
		}

		return out.join("\n");
	};

	/**
	 * Scores the bundle against the data-pattern signatures (data-driven;
	 * Manifest_Patterns.json). Zero confidence → pattern 0 + a red flag on
	 * the entry — surfaced, never guessed.
	 */
	static #identifyPattern(bundle, patterns) {
		const subtags = new Set();
		for (const m of bundle.memberItems) {
			if (m.type !== "tag") continue;
			for (const t of m.parse.tags) {
				if (t.directive === "SUBTAG") subtags.add(t.tag);
			}
		}
		const hasTable = bundle.tables.length > 0;

		let best = null;
		for (const p of patterns.patterns) {
			let score = 0;
			const sig = p.signals ?? {};
			const typeListed = (p.used_by ?? []).includes(bundle.type);
			if (sig.type_required && !typeListed) continue;     // hard gate
			if (typeListed) score += 2;
			if (sig.table === true && hasTable) score += 1;
			if (sig.table === false && !hasTable) score += 1;
			if (sig.table === true && !hasTable) score -= 2;    // wrong shape
			if ((sig.subtags_any ?? []).some((s) => subtags.has(s))) score += 2;
			if (best === null || score > best.score) best = { score, p };
		}

		if (!best || best.score <= 0) {
			bundle.redFlags.push("No data pattern matched confidently — read the captured data manually.");
			return patterns.unclassified;
		}
		return best.p;
	};

	/** Strips markers/markdown for clean manifest text. */
	/**
	 * The capture's own writer requests (ContentConverter.#captureFree → bundle.captureFree {text, key}) that
	 * the entry's lines do not already carry — the entry lists only the MEMBER source blocks, so without this an
	 * opener's words (`[Interactive] Please create a Venn diagram as shown above.`) would reach no output. Data
	 * interactive_placeholder.capture_free_request; env CAPFREEREQ_OFF (no bundle.captureFree → []).
	 */
	static #captureRequests(b, lines) {
		if (!Array.isArray(b.captureFree) || !b.captureFree.length) return [];
		const have = ContentConverter.CaptureFold((lines ?? []).join(" "));
		const seen = new Set(), out = [];
		for (const r of b.captureFree) {
			if (!r?.key || have.includes(r.key) || (r.rawKey && have.includes(r.rawKey)) || seen.has(r.key)) continue;
			seen.add(r.key); out.push(r.text);
		}
		return out;
	};

	static #clean(s) {
		return String(s)
			.replace(/\u{1f534}/gu, "").replace(/\[\/?RED TEXT\]/g, "")
			.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
	};

	/**
	 * RAW-VERBATIM Content renderer. Walks the bundle's member
	 * items in reading order and returns each member's ORIGINAL source text,
	 * UNPROCESSED — the 🔴[RED TEXT] sentinels, the [tags] and the ** bold
	 * markers are ALL preserved, so the developer sees exactly what the writer
	 * authored. A captured table comes through as its own raw block text, which
	 * is already the ┌─── TABLE ───/│ cell ║ cell/└─── END TABLE ─── ASCII box
	 * (DocxExtractor serialises every table into that form — see
	 * Input_Doc_Rules.table_markers), so it renders INLINE at its position with
	 * no extra work. Multiple red spans authored in ONE paragraph become several
	 * member items that all point at the SAME source block, so blocks are
	 * DEDUPED by identity (one line per source block) exactly like the
	 * faithful path. A synthetic member with no source block (rare) falls back to
	 * its own raw text. Only the trailing whitespace of each line is trimmed —
	 * the content itself is never collapsed or stripped.
	 *
	 * @param {Object} b - the interactive bundle
	 * @returns {string[]} the raw Content lines (each already split on newlines)
	 */
	static #rawContent(b) {
		const lines = [];
		const seen = new Set();
		const push = (text) => {
			const s = String(text ?? "");
			if (!s.trim()) return;
			// a table (or any multi-line block) keeps its own line breaks
			for (const ln of s.split("\n")) lines.push(ln.replace(/\s+$/, ""));
		};
		// A QUIZ-type entry keeps the writer's answer
		// key — the parser's ✅ before each highlighted answer (the answer-mark side-channel; the red
		// answer words already show in their own red markers here). Data
		// interactive_placeholder.answer_key; env ANSWERKEY_OFF.
		let ak = Utils.AnswerKeyConfig(DataService.Data.EmitTemplates.interactive_placeholder?.answer_key, b);
		// A word-select table keeps the writer's ticks (the words to be picked are the answers) and each cell on its own
		// row, a cell's own line breaks read as « / » (interactive_placeholder.handoff_table; env WSHANDOFF_OFF)
		const ht = DataService.Data.EmitTemplates.interactive_placeholder?.handoff_table;
		const htOn = !!ht && ht.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[ht.env ?? "WSHANDOFF_OFF"])
			&& [b.type, ...(b.extraTypes ?? [])].some((x) => (ht.types ?? []).includes(x));
		if (htOn && !ak) ak = Utils.AnswerKeyConfig({ ...DataService.Data.EmitTemplates.interactive_placeholder.answer_key, types: ht.types }, b);
		const tableRows = (blk) => {
			const tm = DataService.Data.InputDocRules?.table_markers;
			if (!htOn || blk.kind !== "table" || !Array.isArray(blk.rows) || !tm || !blk.rows.some((r) => r.some((c) => String(c).includes("\n")))) return null;
			const src = ak ? this.#answerKeyRaw(blk, ak) : String(blk.text ?? "");
			let marked = blk.rows;
			if (ak && blk.cellMarks) marked = blk.rows.map((r, ri) => r.map((cell, ci) => { const mk = Utils.AnswerKeyMarks(ak, blk.cellMarks[ri]?.[ci]); return mk.length ? Utils.MarkAnswers(cell, mk, ak.glyph ?? "✅") : cell; }));
			if (!src) return null;
			const one = (c) => String(c).replace(/\s*\n\s*/g, ht.line_join ?? " · ");
			return [tm.open, ...marked.map((cells) => `${tm.row_prefix}${cells.map(one).join(tm.column_separator)}`), tm.close].join("\n");
		};
		// The writer's hyperlinks ride in the block text in the KB 01C form (see #withLinkTargets).
		// Data interactive_placeholder.manifest_link_targets; env HANDOFFLINK_OFF.
		const ltc = DataService.Data.EmitTemplates.interactive_placeholder?.manifest_link_targets;
		const lt = (ltc && ltc.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[ltc.env || "HANDOFFLINK_OFF"])) ? ltc : null;
		for (const m of b.memberItems ?? []) {
			const blk = m.block;
			if (blk) {
				if (seen.has(blk)) continue;   // one line per source block, deduped
				seen.add(blk);
				push(this.#withLinkTargets(tableRows(blk) ?? (ak ? this.#answerKeyRaw(blk, ak) : (blk.text ?? "")), blk, lt));
				for (const h of blk._hoverBlocks ?? []) if (!seen.has(h)) { seen.add(h); push(this.#withLinkTargets(h.text ?? "", h, lt)); }
			} else {                            // synthetic member — no source block
				push(m.type === "black" ? (m.text ?? "") : (m.blackAfter ?? ""));
			}
		}
		return lines;
	};

	/**
	 * A captured block's raw text with the writer's hyperlinks written in. The block
	 * text carries each link's visible words only; block.links holds one
	 * {text, target} per Word run, in reading order. The runs of one link — the
	 * same address, with nothing but whitespace or * / _ markers between them in
	 * the text — become one span written in the data's `form` (KB 01C:
	 * `__words__ [LINK: url]`), a ** pair the span cuts in half moving with it. A
	 * link whose words are themselves a web address is already visible and stays
	 * as it is; a link whose words are not in the text, or have no letters (a
	 * linked picture), is written on its own line after the block
	 * (`unplaced_form`) unless its address already shows.
	 *
	 * @param {string} text - the block's raw text (answer marks already in)
	 * @param {Object} blk - the source block (its `links`)
	 * @param {Object|null} cfg - interactive_placeholder.manifest_link_targets, null when off
	 * @returns {string} the text with every link address carried
	 */
	static #withLinkTargets(text, blk, cfg) {
		if (!cfg || !Array.isArray(blk.links) || !blk.links.length || !text) return text;
		const addressRe = new RegExp(cfg.address_text_pattern ?? "^(?:https?://|www\\.)\\S+$", "i");
		const glueRe = /^[\s*_]*$/;
		const spans = [], unplaced = [];
		let cursor = 0, cur = null;
		const close = () => { if (cur) { spans.push(cur); cursor = cur.end; cur = null; } };
		const links = blk.links;
		for (let i = 0; i < links.length; i++) {
			const url = String(links[i]?.target ?? "").trim();
			const words = String(links[i]?.text ?? "");
			if (!/^https?:\/\//i.test(url) || !words) continue;
			if (cur && cur.url === url) {   // the next run of the open link
				const at = text.indexOf(words, cur.end);
				if (at >= 0 && glueRe.test(text.slice(cur.end, at))) { cur.end = at + words.length; continue; }
			}
			// a run with no letters that continues no link (a linked picture's blank run, a lone bracket): its address
			// is written after the block
			if (!/[\p{L}\p{N}]/u.test(words)) { if (!unplaced.includes(url)) unplaced.push(url); continue; }
			close();
			// the run's place: where it and the runs after it read on without a break, so a short
			// run («Ng») lands beside its neighbours, not on an earlier unlinked match
			let at = text.indexOf(words, cursor);
			for (let k = i + 1, chain = words; at >= 0 && k < Math.min(links.length, i + 4); k++) {
				const next = String(links[k]?.text ?? "");
				const a2 = next ? text.indexOf(chain + next, cursor) : -1;
				if (a2 < 0) break;
				chain += next; at = a2;
			}
			if (at < 0) { if (!unplaced.includes(url)) unplaced.push(url); continue; }
			cur = { start: at, end: at + words.length, url };
		}
		close();
		let out = "", pos = 0;
		for (const s of spans) {
			let { start, end } = s;
			if ((text.slice(start, end).match(/\*\*/g) ?? []).length % 2) {   // keep a bold pair whole
				if (text.slice(start - 2, start) === "**") start -= 2;
				else if (text.slice(end, end + 2) === "**") end += 2;
			}
			if (start < pos) continue;
			const raw = text.slice(start, end);
			const core = raw.trim();
			if (addressRe.test(core.replace(/^[*_]+|[*_]+$/g, "").replace(/[\r\n]+/g, ""))) continue;   // the words are the address (a wrapped one too)
			const lead = raw.slice(0, raw.length - raw.trimStart().length);
			const trail = raw.slice(raw.trimEnd().length);
			out += text.slice(pos, start) + lead + Utils.FillTemplate(cfg.form ?? "__{text}__ [LINK: {url}]", { text: core, url: s.url }) + trail;
			pos = end;
		}
		out += text.slice(pos);
		const extra = unplaced.filter((u) => !out.includes(u))
			.map((u) => Utils.FillTemplate(cfg.unplaced_form ?? "[LINK: {url}]", { url: u }));
		return extra.length ? [out, ...extra].join("\n") : out;
	};

	/**
	 * A source block's raw text with the ✅ before each highlighted answer. A
	 * paragraph is marked in place (Utils.MarkAnswers, by each mark's occurrence index); a
	 * table is re-serialised from its marked cells in the extractor's own table form
	 * (Input_Doc_Rules.table_markers) — only when the unmarked re-serialisation reproduces
	 * block.text EXACTLY, so a table whose text the pipeline changed is never rewritten.
	 */
	static #answerKeyRaw(blk, ak) {
		const text = String(blk.text ?? "");
		const glyph = ak.glyph ?? "✅";
		if (blk.kind === "table" && Array.isArray(blk.rows)) {
			if (!blk.cellMarks) return text;
			const tm = DataService.Data.InputDocRules?.table_markers;
			if (!tm) return text;
			const ser = (rows) => [tm.open, ...rows.map((cells) => `${tm.row_prefix}${cells.join(tm.column_separator)}`), tm.close].join("\n");
			if (ser(blk.rows) !== text) return text;
			return ser(blk.rows.map((r, ri) => r.map((cell, ci) => {
				const mk = Utils.AnswerKeyMarks(ak, blk.cellMarks[ri]?.[ci]);
				return mk.length ? Utils.MarkAnswers(cell, mk, glyph) : cell;
			})));
		}
		const mk = Utils.AnswerKeyMarks(ak, blk.marks);
		return mk.length ? Utils.MarkAnswers(text, mk, glyph) : text;
	};
}

// Node export hook; browsers ignore it.
if (typeof module !== "undefined") module.exports = { ManifestBuilder };
