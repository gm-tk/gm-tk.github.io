/**
 * BilingualBuilder.js
 * ===========================================================================
 * WHAT THIS FILE DOES:
 * Everything to do with rendering a BILINGUAL ("reoTranslate") module's
 * body — a module whose Writers Template author wrote every piece of
 * content TWICE, once in English and once in Te Reo Māori, laid out as a
 * two-column "English | Māori" table. The finished page does NOT show two
 * separate tables side by side — it shows the content INTERLEAVED, Māori
 * element first then its English counterpart, each tagged with a `reo` or
 * `eng` language attribute so the site's front-end can style/toggle them.
 * This file is the machinery that reads the writer's raw table shape and
 * produces that interleaved output. Sixteen statics + five regex fields,
 * grouped by what they're responsible for:
 *
 *   - bilingualTable / bilingualRows / bilingualSplit / langAttr /
 *         bilingualHeader   THE CORE UNFOLD: given a 2-column
 *         English-then-Māori content table, walk it row by row and emit
 *         the Māori cell FIRST then the English cell (interleaved
 *         per-element, not per-row, when section grouping — see below — is
 *         active), with any media (image/audio/video) emitted only ONCE
 *         since it isn't language-specific. Data elements.dual_language.
 *   - bilingualSection / bilingualSectionNum / bilingualLessonNum /
 *         bilingualLessonTitleHtml / reoLessonLetter /
 *         reoActivityNumFromBlock   SECTION GROUPING: the human wraps a
 *         whole bilingual lesson section (opened either by a `[H1] N.M`
 *         decimal sub-section number, or by a `[H2] Lesson N` heading) in
 *         ONE tidy nested wrapper (row > col-md-8 > div.activity when the
 *         section holds a real interactive widget, or a plain grouped
 *         column when it's just prose/media) instead of leaving every
 *         table as its own flat, disconnected row. Data
 *         dual_language.section_grouping (env toggles REONEST_OFF /
 *         REOLESSON_OFF / REOTABLE_OFF).
 *   - bilingualContainer   CALLOUT BOXES: a bilingual table whose first
 *         cell leads with a callout tag (whakataukī / alert / supervisor
 *         note / wānanga / quote) is built as the matching container
 *         (div.whakatauki, div.alert, row.supervisor, …) with its rows
 *         unfolded reo/eng INSIDE it.
 *   - bilingualActivity / isActivityMarker / isCalloutTable   ACTIVITY
 *         GATHERING: recognises the `[Activity Embedded]` marker table
 *         plus whatever widget-spec tables follow it, and gathers them
 *         all into ONE `div.activity[number]` box.
 *   - bilingualAudioImage   PHONICS GRID: recognises a table laid out as
 *         one IMAGE row above one AUDIO row (the phonics/letter-sound
 *         teaching pattern) and builds it as a row of
 *         `col.paddingR > .audioImage` tiles instead of leaving it as raw
 *         table markup. Data dual_language.audio_image (env AUDIOIMG_OFF).
 *
 * WHY SEPARATE FILE:
 * Bilingual rendering is a genuinely self-contained sub-system: none of
 * these statics touch the main content-converter's own running state
 * (page-lesson counters, open-container stack, etc.) — they only read
 * DataService.Data (the shared data-driven config, as everywhere in this
 * codebase) and a small set of values passed in explicitly as arguments.
 * The one thing they DON'T own is the tag normaliser (the class that turns
 * a raw `[Tag]` string into a resolved, canonical tag) — that instance is
 * created and owned by ContentConverter, which passes it into every method
 * here that needs it as a trailing `norm` argument, exactly the same
 * pattern TablesAndGrids and MenuBuilder use. The overall on/off switch for
 * bilingual handling (env toggle REOTRANSLATE_OFF, which decides whether a
 * module even ENTERS "reo mode" in the first place) lives in
 * ContentConverter, not here — this file only ever runs once that decision
 * has already been made upstream.
 *
 * JARGON, EXPLAINED:
 *   - "reoTranslate" / "reo mode"  the module-wide flag meaning "this
 *     module's body content is authored bilingually and needs unfolding."
 *   - "Te Reo" / "reo"  Te Reo Māori, the indigenous language of New
 *     Zealand; many Te Kura modules are published in both English and
 *     Māori.
 *   - "unfold"  turning the writer's compact 2-column table into the
 *     site's actual interleaved HTML elements.
 *
 * WHEN TO WORK HERE:
 * - Changing how a plain bilingual content table is unfolded into
 *   interleaved reo/eng elements -> bilingualTable / bilingualRows /
 *   bilingualSplit.
 * - Changing how a whole lesson SECTION is grouped/boxed -> bilingualSection
 *   and its helper methods.
 * - Changing how a bilingual callout/activity table is built ->
 *   bilingualContainer / bilingualActivity.
 * - Changing how the image-over-audio phonics grid is built ->
 *   bilingualAudioImage.
 * ===========================================================================
 */

class BilingualBuilder {

	/**
	 * The hand-off box for a bilingual-section table the converter cannot unfold or build: `inner` is the box's
	 * content (the raw table, or the banner for a widget a content table names inline). When the hand-off table
	 * list is on (interactive_placeholder.handoff_tables; env HANDOFFTABLE_OFF) the box carries a reference code
	 * and the table is registered on run.handoffTables for its {CODE}_interactives.txt entry (ManifestBuilder).
	 *
	 * @param {string} inner - the box's inner HTML
	 * @param {Object} block - the source table block (its rows and links feed the worklist entry)
	 * @param {ConversionRun} run - the conversion run (the page being converted is run.handoffPage)
	 * @param {string} kind - the entry's one-line description
	 * @returns {string} the box HTML
	 */
	static UnbuiltBox(inner, block, run, kind) {
		const cfg = DataService.Data.EmitTemplates.interactive_placeholder?.handoff_tables;
		const on = !!cfg && cfg.enabled !== false && !!run && !!block
			&& !(typeof process !== "undefined" && process.env && process.env[cfg.env || "HANDOFFTABLE_OFF"]);
		if (!on) return `<div class="cv2-interactive bilingual-unbuilt">\n${inner}\n</div>`;
		if (!Array.isArray(run.handoffTables)) run.handoffTables = [];
		const n = run.handoffTables.length + 1;
		const page = run.handoffPage ?? null;
		const pageIdx = page && Array.isArray(run.pages) ? run.pages.indexOf(page) : -1;
		const ref = Utils.FillTemplate(cfg.ref_template ?? "{code}-{page}-T{n}",
			{ code: run.moduleCode ?? "MODULE", page: Utils.Pad2(pageIdx < 0 ? 0 : pageIdx), n });
		run.handoffTables.push({ n, ref, kind, block, page });
		// the box renders like every hand-off box: the reference-code label and its toggle, the raw table collapsed inside
		// (interactive_placeholder.handoff_tables.collapse — the extract.collapse wrapper; env HANDOFFCOLLAPSE_OFF)
		const hc = cfg.collapse, col = DataService.Data.EmitTemplates.interactive_placeholder?.extract?.collapse;
		if (hc && hc.enabled !== false && col && col.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[hc.env || "HANDOFFCOLLAPSE_OFF"])) {
			const quiet = InteractiveBuilder.QuietMarker({ id: ref, ref, label: ref, type: "bilingualTable", file: ManifestBuilder.FileName(run) });
			if (quiet) return quiet.replace('class="cv2-interactive cv2-int-ref"', 'class="cv2-interactive cv2-int-ref bilingual-unbuilt"').replace(' data-cv2-index=""', "");
			const open = Utils.FillTemplate(col.wrapper_open, { index: "", id: ref, ref })
				.replace('class="cv2-interactive cv2-int-ref"', 'class="cv2-interactive cv2-int-ref bilingual-unbuilt"')
				.replace(' data-cv2-index=""', "");
			return [open, Utils.FillTemplate(col.label_row, { label: ref }), col.content_open, inner, col.content_close, col.wrapper_close].join("\n");
		}
		return `<div class="cv2-interactive bilingual-unbuilt" data-cv2-ref="${ref}">\n${inner}\n</div>`;
	}

	/**
	 * THE BILINGUAL reo/eng UNFOLD — turns a plain 2-column (or 4-column,
	 * with the two extra columns used for proofreading marks) "English |
	 * Māori" content table into the site's actual interleaved output.
	 *
	 * WHAT/HOW: for each row, emits the MĀORI cell (column 2) FIRST as a
	 * `<tag reo>` element, then the ENGLISH cell (column 1) SECOND as a
	 * `<tag eng>` element, all inside ONE shared `row > col-md-8` wrapper;
	 * any media in the row (image/audio/video) is emitted only ONCE since
	 * it isn't language-specific and doesn't need a reo/eng pair. Returns
	 * null when the table isn't actually an English|Māori bilingual table
	 * at all (its header row doesn't say so) — that lets a front-matter,
	 * widget-spec, or plain data table safely fall through to the normal,
	 * non-bilingual rendering paths instead.
	 *
	 * @param {Object} block - a table block, e.g. { rows: [["English","Māori"], ["Hello","Kia ora"]] }
	 * @param {ConversionRun} run - the current run
	 * @param {TagNormaliser} norm - resolves any `[Tag]` markers found inside cells
	 * @returns {string|null} the rendered wrapper HTML, or null when this isn't a bilingual table
	 */
	static bilingualTable(block, run, norm, forceNoHeader = false) {
		const cfg = DataService.Data.EmitTemplates.elements?.dual_language;
		if (!cfg || cfg.enabled === false) return null;
		const rows = block.rows ?? [];
		// THE HEADER-LESS PAIRED TABLE (dual_language.headerless_paired_rows; env REOPAIRROWS_OFF): no English ║ Māori header
		// row, every row two cells opening with the SAME structural lead tag ([Body] / [H#]) — the one-row introduction or
		// closing-karakia table whose pair IS the content. It unfolds like a headed table; its column orientation is read
		// from the cells (the Māori-marker score), so a Māori-first table pairs the right way round. Before, the header
		// requirement sent it to the bilingual-unbuilt hand-off box.
		const paired = forceNoHeader ? null : this.#headerlessPairedRows(block, cfg);
		if (!paired && (rows.length < 2 || !Array.isArray(rows[0]) || rows[0].length < 2)) return null;
		// requires an English|Māori header row — EXCEPT for the table the
		// [MODULE CONTENT: PAGE n] marker introduces (the MTK
		// drop-down-menu template): PNR102/PNR104 open that table with
		// "Module Introduction | Kōwae Ako Whakataki" instead of the header,
		// but the column orientation is the same English|Māori as everywhere
		// else in the template (the caller passes forceNoHeader=true for it).
		if (!paired && !forceNoHeader && !this.bilingualHeader(block)) return null;
		if (paired) run?.AddNote?.("info", "BilingualBuilder",
			`A header-less table whose cells open with the same lead tag is the reo / English pair itself${paired.swap ? " (Māori column first)" : ""} (dual_language.headerless_paired_rows).`);
		const out = this.bilingualRows(paired?.swap ? { ...block, rows: rows.map((r) => [r[1], r[0]]) } : block, run, undefined, norm);
		if (!out.length) return null;
		let html = `${cfg.wrapper_open}\n${out.join("\n")}\n${cfg.wrapper_close}`;
		// Sometimes the content table EMBEDS a widget reference (the writer wrote
		// `[Interactive] [Flipcard]`/`[Carousel]`/… INLINE in the middle of the body
		// text); the human build shows that widget SEPARATELY, after the intro prose,
		// rather than swallowing the whole table into the widget itself. The
		// over-capture guard elsewhere correctly stops the WHOLE table being captured
		// as that widget — but that means the WIDGET placeholder marker the human
		// build ships is otherwise lost entirely (the module-structure comparison
		// tooling then dips on modules that never got a placeholder box at all, e.g.
		// TRR113). So here we append ONE extra cv2 placeholder box after the unfolded
		// prose (it collapses to the same generic "un-built widget" marker the
		// comparison tooling recognises) so the unfolded prose KEEPS a visible trace
		// of its widget. Only fires for an actual bracketed widget invocation — never
		// for ordinary [H#]/[Body]/[Item]/[Image]/[Audio] content markers. Gated by
		// content_table_guard.
		const guard = cfg.content_table_guard;
		if (guard && guard.enabled !== false
			&& /\[\s*(?:interactive|flip\s?cards?|carousel|audio\s?hover|drop\s?down|multi(?:ple)?\s?choice|word\s?(?:find|select)|memory\s?game|radio\s?button|sketcher|drag\s?and\s?drop|word\s?drag|reorder|crossword)\b/i.test(this.#widgetText(block))) {
			html += "\n" + this.UnbuiltBox(`<p style="color: #d9480f; font-weight: bold">⚙ INTERACTIVE (un-built) — bilingual widget embedded in the content table; develop from the source table.</p>`,
				block, run, "a widget the bilingual content table names inline — the table below is its source");
		}
		return html;
	};

	// Matches a bilingual content cell that REFERENCES an interactive widget inline
	// (e.g. the writer wrote "[Interactive] [Flipcard]" or "[Carousel]" as part of
	// the cell's own text) rather than the widget having its own separate table.
	// The human build renders that widget SEPARATELY from the unfolded prose.
	// Shared by bilingualTable (which appends the placeholder-box guard) and
	// bilingualSection (which uses it to spot a section's embedded-widget marker).
	static embeddedWidgetRe = /\[\s*(?:interactive|flip\s?cards?|carousel|audio\s?hover|drop\s?down|multi(?:ple)?\s?choice|word\s?(?:find|select)|memory\s?game|radio\s?button|sketcher|drag\s?and\s?drop|word\s?drag|reorder|crossword)\b/i;
	// Matches a bilingual SECTION-opening tag: a [H1] tag whose text is a decimal
	// sub-section number like "1.1", "1.2", "2.1" — this is what tells bilingualSection
	// a new lesson section is starting.
	static sectionNumRe = /\[\s*h1\s*\]\s*(\d+\.\d+)/i;
	// Matches a standalone "Activity NX:" / "Ngohe NX:" label line on its own (e.g.
	// "Activity 1A:") — the human LIFTS this number up onto the activity box's own
	// number= attribute instead of ever rendering it as ordinary body prose, so
	// wherever this matches, the line itself gets dropped from the rendered output.
	// Matched against the element's text with any [tag] markers already stripped out.
	static actLabelRe = /^\s*(?:activity|ngohe)\s*\d+\s*[a-z]?\s*:?\s*$/i;

	/**
	 * Pulls the activity number (e.g. "1A") out of a block's own
	 * "Activity NX:" / "Ngohe NX:" text, if it has one.
	 *
	 * @param {Object} block - a content block
	 * @returns {string|null} the upper-cased, whitespace-free number (e.g. "1A"), or null when the block carries no such label
	 */
	static reoActivityNumFromBlock(block) {
		const m = /\b(?:activity|ngohe)\s*([0-9]+\s*[a-z]?)\s*:/i.exec(block?.text || "");
		return m ? m[1].replace(/\s+/g, "").toUpperCase() : null;
	};

	/**
	 * The INNER-rows half of the bilingual unfold, factored out of
	 * bilingualTable so bilingualSection (below) can also call it and nest
	 * the result inside its own section wrapper.
	 *
	 * WHAT IT DOES: returns the interleaved
	 * `<tag reo>{Māori}</tag><tag eng>{English}</tag>` elements plus a
	 * separate media array, for a 2-column (or 4-column, with proofing
	 * columns) bilingual table — WITHOUT the outer `row > col-md-8`
	 * wrapper bilingualTable adds, so a caller that wants to nest this
	 * content inside a bigger structure (a lesson section box) can do so
	 * freely. Skips the `English|Māori` header row when the table has one;
	 * a header-less section table's leading `[H1]/[H2]/[Body]` rows are
	 * treated as ordinary content instead.
	 *
	 * @param {Object} block - a bilingual table block
	 * @param {ConversionRun} run - the current run
	 * @param {number} [fromRow] - row index to start from (used by a `[H2] Lesson N` opener to skip its own title row, which is rendered separately); when omitted, the default header-skip rule applies
	 * @param {TagNormaliser} norm - resolves any `[Tag]` markers found inside cells
	 * @returns {string[]} rendered, interleaved reo/eng element and media HTML fragments, in emission order
	 */
	static bilingualRows(block, run, fromRow, norm) {
		const out = this.#pairRows(block, run, fromRow, norm);
		const note = out.length && !block?._answerKeyBuilt ? this.#thirdColumnNote(block, run, fromRow) : "";
		return note ? [...out, note] : out;
	}

	/**
	 * The pair unfold reads a row's first two cells, so the words of any later column would reach no page: they are
	 * carried in a Writers Note beside the table (elements.dual_language.third_column_note; env THIRDCOLNOTE_OFF).
	 */
	static #thirdColumnNote(block, run, fromRow) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.third_column_note;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "THIRDCOLNOTE_OFF"])) return "";
		const clean = (x) => String(x ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, " ").replace(/\*+/g, "").replace(/\s+/g, " ").trim();
		const cells = (block?.rows ?? []).slice(fromRow ?? 0).flatMap((r) => (Array.isArray(r) ? r.slice(2) : []).map(clean)).filter((x) => /\p{L}{2}/u.test(x));
		if (!cells.length) return "";
		return NotesAndComments.redFlag(Utils.FillTemplate(c.note, { cells: cells.join(c.joiner ?? " ¦ ") }), run, "cs");
	}

	/**
	 * The picture quiz typed as its answer key: «Image ║ Correct answer ║ Incorrect answer», a picture and one mark a row
	 * (elements.dual_language.answer_key_quiz; env REOANSWERKEY_OFF). Null when any row is anything else.
	 */
	static #answerKeyQuiz(block, run, norm) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.answer_key_quiz;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOANSWERKEY_OFF"])) return null;
		const rows = (block?.rows ?? []).filter(Array.isArray), plain = (x) => String(x ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, " ").replace(/\*/g, "").replace(/\s+/g, " ").trim();
		if (rows.length < (c.min_rows ?? 3) + 1 || rows.some((r) => r.length !== 3)) return null;
		const head = rows[0].map(plain);
		if (![c.image_head, c.right_head, c.wrong_head].every((p, i) => new RegExp(p, "i").test(head[i]))) return null;
		const options = [];
		for (const r of rows.slice(1)) {
			const [pic, right, wrong] = r.map(plain);
			if (!pic && !right && !wrong) continue;
			if (!pic || !!right === !!wrong || (right || wrong).split(" ").length > 1) return null;
			const words = pic.replace(/\[[^\]]*\]/g, " ").replace(/_/g, "").replace(/\s+/g, " ").trim();
			const picture = words ? TablesAndGrids.cellImage(words, run, block.links ?? null).filter(Boolean) : [];
			if (picture.filter((m) => /^\s*<img\b/.test(m)).length !== 1) return null;
			options.push(Utils.FillTemplate(c.option, { value: right ? c.right : "", picture: picture.join("") }));
		}
		const rights = options.filter((o) => o.includes(c.right)).length;
		return options.length >= (c.min_rows ?? 3) && rights ? [rights > 1 ? c.open.replace("autoCheck", c.many ?? "autoCheck") : c.open, ...options, c.close].join("\n") : null;
	}

	/**
	 * The quiz typed one question a row: a sentence, sound or picture, then its choices, one ticked (elements.dual_language.row_quiz;
	 * env ROWQUIZ_OFF). `ask` is the writer's request over the table. Null when any row is anything else.
	 */
	static #rowQuiz(block, run, norm, ask = "") {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.row_quiz;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env])) return null;
		const d = c.drag?.enabled && !(typeof process !== "undefined" && process.env && process.env[c.drag.env]) && !new RegExp(c.drag.never, "i").test(ask) ? c.drag : null;
		const heads = (block?.rows?.[0] ?? []).map((x) => String(x ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]|\*/gu, " ").replace(/\s+/g, " ").trim());
		const inOrder = !!d && heads.filter((h) => new RegExp(d.piece_head, "i").test(h)).length >= 2;
		const toDrag = inOrder || (!!d && new RegExp(d.ask, "i").test(ask));
		if (!toDrag && new RegExp(c.decline_ask, "i").test(ask)) return null;
		const plain = (x) => String(x ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, " ").replace(/\*/g, "").replace(/\s+/g, " ").trim();
		const rows = (block?.rows ?? []).filter((r) => Array.isArray(r) && r.some((x) => plain(x)));
		if (rows.length < c.min_rows + 1) return null;
		const width = Math.max(...rows.map((r) => r.length));
		const roles = [];
		for (let k = 0; k < width; k++) {
			const h = plain(rows[0][k]).replace(/^\[\s*|\s*\]$/g, "").trim();
			if (inOrder && new RegExp(d.piece_head, "i").test(h)) { roles.push("piece"); continue; }
			const role = ["picture", "audio", "text", "choice"].find((r) => new RegExp(c[r + "_head"], "i").test(h));
			// a first column with no heading that holds the pictures is the picture column
			if (k === 0 && !h && rows.slice(1).every((r) => /\[\s*image/i.test(String(r[0])))) { roles.push("picture"); continue; }
			if (k > 0 && new RegExp(c.answer_head, "i").test(h)) { roles.push("answer"); continue; }
			if (!role || (k === 0 && role === "choice") || (!h && !["choice", "audio", "answer"].includes(roles[k - 1]))) return null;
			roles.push(role);
		}
		const tick = new RegExp(c.tick, "u"), out = [], names = [];
		const bare = (x) => plain(x).replace(tick, "").trim();
		// «āe ║ kāo», one of them filled in each row, or one «Answer» column of a few words: the choices are the words the column holds
		const picks = roles.map((x, k) => (x === "choice" || x === "answer" ? k : -1)).filter((k) => k >= 0);
		if (!picks.length !== inOrder) return null;
		const lone = !toDrag && rows.slice(1).every((r) => picks.filter((k) => plain(r[k])).length === 1 && !/\s\/\s/.test(picks.map((k) => plain(r[k])).join("")));
		const said = lone ? [...new Set(picks.flatMap((k) => rows.slice(1).map((r) => bare(r[k]))).filter(Boolean))] : [];
		if (lone && (said.length < 2 || said.length > 3 || said.some((x) => x.length < 2))) return null;
		if (!lone && roles.includes("answer")) return null;
		for (const r of rows.slice(1)) {
			const lead = [], choices = [], pieces = [];
			let gapLine = "";
			if (lone) for (const x of said) choices.push({ right: picks.some((k) => bare(r[k]) === x), text: x });
			for (let k = 0; k < width; k++) {
				if (!plain(r[k]) || (lone && picks.includes(k))) continue;
				if (roles[k] === "piece") { if (/[\[\]]|https?:/.test(plain(r[k]))) return null; pieces.push(plain(r[k])); }
				else if (roles[k] === "choice") {
					for (const part of plain(r[k]).split(/\s+\/\s+/)) if (part) choices.push({ right: tick.test(part), text: part.replace(tick, "").trim() });
				} else if (roles[k] === "text") {
					const t = plain(String(r[k]).replace(/\u{1f534}\[RED TEXT\]\s*\[?\s*(?:word|letter)\s*\]?\s*\[\/RED TEXT\]\u{1f534}/giu, " " + c.blank + " ")).replace(/\s+([.?!,])/g, "$1");
					if (/[\[\]]|https?:/.test(t)) return null;
					if (toDrag && !inOrder) {
						if (gapLine || (t.match(new RegExp(d.gap, "g")) ?? []).length !== 1) return null;
						gapLine = t; continue;
					}
					lead.push(Utils.FillTemplate(c.question_text, { text: Utils.EscapeHtml(t) }));
				} else {
					const s = this.bilingualSplit(r[k], run, norm, block?.wtPage, block?.links);
					if (!s.media.length && !(d && s.text.length)) return null;
					if (!s.media.length) lead.push(...s.text.map((p) => this.langAttr(p, "reo")));
					lead.push(...s.media);
					if (roles[k] === "audio") names.push(plain(String(r[k]).replace(/\[[^\]]*\]/g, " ")));
				}
			}
			if (inOrder) {
				if (pieces.length < 2) return null;
				out.push([d.row_open, ...lead, d.drag_open, Utils.FillTemplate(d.line, { text: pieces.map((_, k) => Utils.FillTemplate(d.drop, { n: k + 1 })).join(" ") }), d.tiles_open,
					...pieces.map((x, k) => Utils.FillTemplate(d.tile, { n: k + 1, text: Utils.EscapeHtml(x) })), d.drag_close, d.row_close].join("\n"));
				continue;
			}
			if ((!lead.length && !(toDrag && block?._gapAlone)) || choices.length < 2 || choices.filter((x) => x.right).length !== 1) return null;
			if (choices.some((x) => !x.text || /[\[\]]|https?:|^_+$/.test(x.text) || x.text.split(" ").length > c.max_words)) return null;
			if (new Set(choices.map((x) => x.text)).size !== choices.length) return null;
			if (toDrag) {
				if (!gapLine) return null;
				const n = choices.findIndex((x) => x.right) + 1;
				out.push([d.row_open, ...lead, d.drag_open, Utils.FillTemplate(d.line, { text: Utils.EscapeHtml(gapLine).replace(new RegExp(d.gap), " " + Utils.FillTemplate(d.drop, { n }) + " ").replace(/\s+/g, " ").replace(/\s+([.?!,])/g, "$1").trim() }), d.tiles_open,
					...choices.map((x, k) => Utils.FillTemplate(d.tile, { n: k + 1, text: Utils.EscapeHtml(x.text) })), d.drag_close, d.row_close].join("\n"));
				continue;
			}
			out.push([c.question_open, ...lead, '<div class="mcqOptions">',
				...choices.map((x) => Utils.FillTemplate(c.option, { value: x.right ? c.right : "", text: Utils.EscapeHtml(x.text) })), "</div>", "</div>"].join("\n"));
		}
		return [toDrag ? d.open : c.open, ...out, toDrag ? d.close : c.close].join("\n") + (names.length ? "\n" + NotesAndComments.redFlag(Utils.FillTemplate(c.note, { names: names.join(" ¦ ") }), run, "designer") : "");
	}

	/**
	 * The bilingual activity typed as a table under its own request (elements.dual_language.embedded_tables; env BILEMBED_OFF).
	 * `build(type, block)` tries the kind of activity the writer named. Null when the table is none of the forms.
	 */
	static EmbeddedTable(bundle, run, norm, build) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.embedded_tables;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "BILEMBED_OFF"])) return null;
		const re = (p) => new RegExp(p, "iu"), fill = Utils.FillTemplate, esc = Utils.EscapeHtml;
		const flat = (x) => String(x ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\*/g, "").replace(/\s+/g, " ").trim();
		const members = bundle?.memberItems ?? [];
		if (members.some((m) => m?.type === "black" && flat(m.text) && !/^\p{Lu}{2,4}$/u.test(flat(m.text))) || members.some((m) => !["tag", "table", "black"].includes(m?.type))) return null;
		const tables = [...new Set([...(bundle?.tables ?? []), ...members.filter((m) => m.type === "table").map((m) => m.block)])].filter(Boolean);
		let ask = [...new Set([bundle?.activityOwner, ...(bundle?.openerItems ?? []), ...members])].filter((m) => m?.type === "tag").map((m) => flat(m.text) + " " + flat(m.blackAfter)).join(" / ");
		// the marker line, the two-language header and the instructions stand on the page already: the task's own rows are what is left
		const left = [], said1 = [];
		let inOne = false;
		for (const t of tables) {
			const rows = (t.rows ?? []).filter((r) => Array.isArray(r) && r.some((x) => flat(x)));
			let from = 0;
			const told = [];
			for (; from < rows.length; from++) {
				const said = rows[from].map(flat).filter(Boolean);
				if (re(c.marker).test(said[0]) && said.length === 1) { ask += " " + said[0]; continue; }
				if (this.bilingualHeader({ rows: [rows[from]] }) || said.every((x) => /^\[\s*(?:h[1-6]|body)\s*\]/i.test(x) && x.length > 8) && !(said.length === 1 && said[0].split(/\s\/\s/).length > 5)) { told.push(rows[from].map((x) => String(x ?? "").replace(/\u{1f534}\[RED TEXT\]\s*\[\s*interactive\s*\][^\[]*\[\/RED TEXT\]\u{1f534}/giu, ""))); continue; }
				break;
			}
			// (an instruction table with no «English | Māori» row of its own is on the page already)
			if (told.length && from < rows.length) inOne = true;
			if (told.length && (from < rows.length || this.bilingualHeader({ rows: [told[0]] }))) said1.push({ ...t, rows: told });
			if (from < rows.length) left.push({ ...t, rows: rows.slice(from) });
		}
		if (left.length !== 1 || !re("^\\W*(?:activity|interactive|please|drag|memory|carousel|the\\s+table)").test(ask) || re(c.decline_ask).test(ask)) return null;
		const block = left[0], tick = re(c.tick), names = [];
		if (bundle._said && block.rows.some((r) => r.some((x) => /^(?:tick|cross)\s+column\b/i.test(flat(x).replace(/^\W+/, ""))))) return null;
		const words = (x) => flat(x).replace(/\[[^\]]*\]/g, " ").replace(/https?:\S+/g, " ").replace(/_/g, "").replace(/\s+/g, " ").trim();
		const bare = (x) => words(x).replace(tick, "").trim();
		const isSound = (x) => /\[\s*audio(?!\s*hover)|^audio\s+of\s/i.test(flat(x)), isPic = (x) => /\[\s*image/i.test(flat(x));
		// one cell as the page shows it: its picture, its recording, or its words
		const show = (x) => {
			if (isPic(x)) { const m = this.bilingualSplit(x, run, norm, block.wtPage, block.links).media; return m.length ? m.join("\n") : null; }
			if (isSound(x)) { const n = bare(x).replace(/^audio\s+of\s+/i, ""); if (!n) return null; names.push(n); return fill(c.sound, { name: esc(n) }); }
			const t = bare(x); return t && !/[\[\]]|^(?:image|picture)\s+of\s/i.test(t) ? "<p>" + esc(t) + "</p>" : null;
		};
		const done = (html) => {
			// a mark of the writer's own left in the words is an answer shown to the learner: not read right, so left as it is
			if (html === null || (bundle._said && /[✔✓√]|\bü|ü\b/.test(html))) return null;
			bundle.realisedTables = true;
			bundle._embedded = new RegExp(c.plain_request, "iu");
			// the task's instructions, in both languages, stand over it
			const lead = (bundle._said ? [] : said1).flatMap((t) => (t.rows.length === 1 && this.bilingualHeader(t) ? [] : this.bilingualRows(t, run, undefined, norm)));
			const out = (lead.length ? lead.join("\n") + "\n" : "") + html.replace(/\{reset\}/g, c.reset) + (names.length ? "\n" + NotesAndComments.redFlag(fill(c.note, { names: names.join(" ¦ ") }), run, "designer") : "");
			return inOne && !bundle._said ? "<!--cv2-emb-->" + out + "<!--/cv2-emb-->" : out;
		};
		let rows = block.rows;
		// «Line 1 ║ …»: the writer's own row numbers are not part of the task
		if (rows.length > 2 && rows[0].length > 2 && /^line\s*(?:number|no\.?)?$/i.test(flat(rows[0][0])) && rows.slice(1).every((r) => /^line\s*\d+$/i.test(flat(r[0])))) rows = rows.map((r) => r.slice(1));
		const width = Math.max(...rows.map((r) => r.length));
		const cell = (r, k) => r?.[k] ?? "";

		// one cell of words
		if (rows.length === 1 && width === 1) {
			const lines = String(rows[0][0] ?? "").split(/\s+\/\s+/).filter((x) => flat(x));
			if (lines.length < 4) return null;
			const red = /\u{1f534}\[RED TEXT\]\s*([\s\S]*?)\s*\[\/RED TEXT\]\u{1f534}/gu;
			const parts = [...new Set([...lines.join(" / ").matchAll(red)].map((m) => flat(m[1])))];
			if (parts.length === 1 && !tick.test(parts[0]) && parts[0].length > 1 && lines.every((x) => new RegExp(red.source, "u").test(x)) && lines.some((x) => flat(x) !== parts[0])) {
				const v = esc(parts[0]), span = fill(c.select.span, { v });
				return done([fill(c.select.open, { v }), ...lines.map((x) => fill(c.select.word, { text: x.split(new RegExp(red.source.replace("(", "(?:"), "u")).map((y) => esc(y.replace(/\*/g, "").trim())).join(span) })), c.select.close].join("\n"));
			}
			// the right ones ticked, the others not: the right ones go into the box
			const items = lines.filter((x) => !/^\[/.test(flat(x))).map((x) => ({ right: tick.test(flat(x)), text: flat(x).replace(tick, "").replace(/\s+x$/i, "").trim() }));
			if (items.length < 4 || items.some((x) => !x.text || /[\[\]]/.test(x.text) || x.text.length > 30)) return null;
			return done(this.#embeddedBox(items.map((x) => ({ right: x.right, html: "<p>" + esc(x.text) + "</p>" })), c));
		}
		// «kai x2 / pai x 2»: each word is a pair of cards
		if (width === 1 && /\bmemory/i.test(ask) && rows.length >= 3 && rows.every((r) => /\bx\s*2\s*$/i.test(words(r[0])))) {
			const w = rows.map((r) => words(r[0]).replace(/\s*x\s*2\s*$/i, "").trim());
			const html = typeof build === "function" && w.every(Boolean) ? build("memoryGame", { ...block, links: [], rows: [["Card", "Match"], ...w.map((x) => [x, x])] }) : null;
			if (html && rows.every((r) => isSound(r[0]))) names.push(...w);
			return html ? done(html) : null;
		}
		if (width < 2 || rows.length < 2) return null;
		let head = [...Array(width).keys()].map((k) => flat(cell(rows[0], k))), body = rows.slice(1);
		const headless = isSound(head[0]) && /\bitem\b/i.test(head[0]) || rows[0].some((x) => tick.test(flat(x)));
		// a grid of words or recordings, the right ones ticked wherever they stand
		if (headless && rows.some((r) => tick.test(flat(r[0])))) {
			const on = [...new Set(rows.flat().filter((x) => tick.test(flat(x))).map(bare))];
			if (on.length === 1 && re(c.pick_ask).test(ask) && !re("\\bdrag").test(ask)) {
				if (rows.flat().some((x) => /[\[\]]/.test(words(x)) || isSound(x) || isPic(x))) return null;
				const v = esc(on[0]);
				return done([fill(c.select.open, { v }).replace("oneSelect\"", "oneSelect\" layout=\"table\""), c.select.grid_open,
					...rows.map((r) => fill(c.select.grid_row, { cells: r.filter((x) => flat(x)).map((x) => fill(c.select.grid_cell, { text: fill(c.select.span, { v: esc(bare(x)) }) })).join("\n") })), c.select.grid_close, c.select.close].join("\n"));
			}
			const items = rows.flat().filter((x) => flat(x)).map((x) => ({ right: tick.test(flat(x)), html: show(x) }));
			return items.some((x) => !x.html) ? null : done(this.#embeddedBox(items, c));
		}
		if (headless) { head = rows[0].map((x, k) => (k ? "Choice " + k : isSound(x) ? "Audio" : isPic(x) ? "Picture" : "Text")); body = rows; }
		head = head.map((x) => x.replace(/^\[H\d\]\s*/i, "").trim());
		const state = (x) => { const t = bare(x); return tick.test(flat(x)) && t.split(" ").length <= 2 ? 1 : !flat(x) ? 0 : re(c.yes).test(t) || re(c.no).test(t) ? 2 : 3; };

		// «Audio ║ To go into the box» with yes / no
		if (width === 2 && body.every((r) => re(c.yes).test(bare(cell(r, 1))) || re(c.no).test(bare(cell(r, 1)))) && /\bbox\b/i.test(head[1])) {
			const items = body.map((r) => ({ right: re(c.yes).test(bare(cell(r, 1))), html: show(cell(r, 0)) }));
			return items.some((x) => !x.html) ? null : done(this.#embeddedBox(items, c));
		}
		// columns that only hold ticks or yes / no words: which column is right for each row
		let from = width;
		while (from > 1 && body.every((r) => state(cell(r, from - 1)) < 3)) from--;
		const cols = width - from;
		if (cols >= 2) {
			const at = body.map((r) => {
				const st = [...Array(cols).keys()].map((k) => state(cell(r, k + from)));
				const t = st.filter((x) => x === 1).length, f = st.filter((x) => x === 2).length;
				return t === 1 ? st.indexOf(1) : t === 0 && f === 1 ? st.indexOf(2) : -1;
			});
			if (at.some((x) => x < 0)) return null;
			const label = [...Array(cols).keys()].map((k) => (headless ? bare(cell(body[0], k + from)) : head[k + from].replace(/\s*\((?:true|false)\)\s*$/i, "")).trim());
			// a column with no name of its own is named by the one word it holds («āe ║ kāo» under «Auto Check»)
			label.forEach((x, k) => { const own = [...new Set(body.map((r) => bare(cell(r, k + from))).filter(Boolean))]; if ((!x || /^auto\s*check$/i.test(x)) && own.length === 1) label[k] = own[0]; });
			if (label.some((x) => !x || /[\[\]]|^auto\s*check$/i.test(x)) || new Set(label).size < cols) return null;
			const lead = body.map((r) => { const l = [...Array(from).keys()].filter((k) => flat(cell(r, k))).map((k) => show(cell(r, k))); return l.length && l.every(Boolean) ? l.join("\n") : null; });
			if (lead.some((x) => !x)) return null;
			if (cols === 2) return done([fill(c.radio.open, { a: esc(label[0]), b: esc(label[1]) }), ...lead.map((x, i) => fill(c.radio.row, { lead: x, answer: String(at[i] === 0) })), c.radio.close].join("\n"));
			const q = DataService.Data.EmitTemplates.elements.dual_language.row_quiz;
			return done([q.open, ...lead.map((x, i) => [q.question_open, x, '<div class="mcqOptions">', ...label.map((t, k) => fill(q.option, { value: at[i] === k ? q.right : "", text: esc(t) })), "</div>", "</div>"].join("\n")), q.close].join("\n"));
		}
		// a question a row: the row quiz reads it, its recorded choices by the words they say
		if (!(width === 2 && head.every((h) => /\bchunk$/i.test(h)))) {
			const say = (x) => (isSound(x) && !isPic(x) ? words(x) : x);
			const drag = /\bdrag|\bdrop/i.test(ask);
			const h2 = head.map((x) => { for (const [p, to] of c.heads) if (re(p).test(x)) return to; return x; }).map((x, k) => (k && (isSound(cell(body[0], k)) && /^audio\s*\d$/i.test(x) || drag && /^word\s*\d$/i.test(x)) ? "Chunk " + k : x.replace(/\s*\[\s*audio\s*hover\s*\]\s*$/i, "").trim() || x));
			const isPick = (h) => /\bchoice|\boption|chunk/i.test(h) || !h;
			const r2 = body.map((r) => [...Array(width).keys()].map((k) => (/^letters$/i.test(h2[k] ?? "") ? flat(cell(r, k)).replace(/\s+ü(?=\s|$)/g, "ü").split(" ").join(" / ") : isPick(h2[k] ?? "") ? say(cell(r, k)) : String(cell(r, k)).replace(/\[\s*missing\s+(?:word|syllable|letter)\s*\]/gi, "_____"))));
			// the word printed beside its own recording gives the answer away: only the recording is asked
			const wk = h2.findIndex((h) => /^(?:text|word)$/i.test(h)), sk = [...Array(width).keys()].filter((k) => !isPick(h2[k] ?? "") && isSound(cell(body[0], k)));
			if (wk >= 0 && sk.length === 1 && body.every((r) => bare(cell(r, wk)) === bare(cell(r, sk[0])))) { h2.splice(wk, 1); for (const r of r2) r.splice(wk, 1); }
			const spoken = body.flatMap((r) => [...Array(width).keys()].filter((k) => isPick(h2[k] ?? "") && isSound(cell(r, k))).map((k) => bare(cell(r, k))));
			// «Correct choice ║ Incorrect choice 1»: the column says which is right, so its place in the row is not kept
			const good = head.findIndex((h) => /^correct\s+(?:choice|answer|option)$/i.test(h)), bad = head.map((h, k) => (/^incorrect\s+(?:choice|answer|option)\b/i.test(h) ? k : -1)).filter((k) => k >= 0);
			if (good > 0 && bad.length) { const ks = [good, ...bad].sort((a, b) => a - b); ks.forEach((k, i) => { h2[k] = "Choice " + (i + 1); }); r2.forEach((r, n) => { const v = ks.map((k) => (k === good ? r[k] + " ✔" : r[k])); ks.forEach((k, i) => { r[k] = v[(i + n + 1) % ks.length]; }); }); }
			const quiz = this.#rowQuiz({ ...block, _gapAlone: true, rows: [r2[0].map((_, k) => (h2[k] ?? "").replace(/^letters$/i, "Choice")), ...r2] }, run, norm, ask.replace(/\[?\s*carousel\s*\]?|\bslides?\b/gi, " "));
			const html = quiz && /\bcarousel\b/i.test(ask) ? this.#embeddedSlides(quiz, c) : quiz;
			if (html) { names.push(...spoken); return done(html); }
		}
		// a sentence with numbered gaps, their words in columns of their own or numbered in one cell
		{
			const at = head.findIndex((h) => /^(?:sentence|text)$/i.test(h)), gap = /(?:\[\s*(?:word\s*)?(\d)\s*\])\s*_*/gi;
			const w = head.map((h, k) => (/^(?:correct|missing)\s+words?\b/i.test(h) ? k : -1)).filter((k) => k >= 0);
			if (at >= 0 && w.length && w[0] > at && re("\\bdrag|\\bdrop").test(ask)) {
				const q = DataService.Data.EmitTemplates.elements.dual_language.row_quiz.drag, out = [];
				for (const r of body) {
					const t = flat(cell(r, at)), n = [...t.matchAll(gap)].map((m) => +m[1]);
					const said = w.length > 1 ? w.map((k) => bare(cell(r, k))) : flat(cell(r, w[0])).split(/\s+\/\s+/).map((x) => x.replace(/^\[\s*\d\s*\]\s*/, "").trim());
					if (n.length < 2 || n.length !== said.length || n.some((x, i) => x !== i + 1) || said.some((x) => !x || /[\[\]]/.test(x))) return null;
					const lead = [...Array(width).keys()].filter((k) => k !== at && !w.includes(k) && flat(cell(r, k))).map((k) => show(cell(r, k)));
					if (lead.some((x) => !x)) return null;
					out.push([q.row_open, ...lead, this.#embeddedGaps(esc(t).replace(gap, (m, k) => fill(q.drop, { n: k })).replace(/\s+([.?!,])/g, "$1").replace(/\.\s*\.$/, "."), said, q), q.row_close].join("\n"));
				}
				const html = [q.open, ...out, q.close].join("\n");
				return done(/\bcarousel\b/i.test(ask) ? this.#embeddedSlides(html, c) : html);
			}
		}
		// «1st ae ║ 2nd ae» over «o a ü i u eü»: the letters that make the sound, once a cell
		if (body.length === 1 && head.every((h) => /^\d(?:st|nd|rd|th)\s+\p{L}{2}\b/u.test(h)) && re("\\bdrag|\\bdrop").test(ask)) {
			const q = DataService.Data.EmitTemplates.elements.dual_language.row_quiz.drag, out = [];
			for (let k = 0; k < width; k++) {
				const goal = [.../\s(\p{L}{2})\b/u.exec(head[k])[1]], seen = new Set();
				const tiles = flat(cell(body[0], k)).replace(/\s+ü(?=\s|$)/g, "ü").split(" ").map((x) => ({ right: /.ü$/.test(x), text: x.replace(/(.)ü$/, "$1") }));
				const opt = tiles.map((x) => { const i = x.right && !seen.has(x.text) ? goal.indexOf(x.text) + 1 : 0; if (i) seen.add(x.text); return i; });
				if (seen.size !== 2) return null;
				let spare = 2;
				out.push([q.row_open, q.drag_open, fill(q.line, { text: k + 1 + ". " + fill(q.drop, { n: 1 }) + " " + fill(q.drop, { n: 2 }) }), q.tiles_open, ...tiles.map((x, i) => fill(q.tile, { n: opt[i] || ++spare, text: esc(x.text) })), q.drag_close, q.row_close].join("\n"));
			}
			return done([q.open, ...out, q.close].join("\n"));
		}
		// a heading and its own items a row
		if (width >= 3 && /\b(?:group|column)\s+heading\b/i.test(head[0]) && head.slice(1).every((x) => /^correct\b/i.test(x))) {
			const heads = body.map((r) => { const t = bare(cell(r, 0)).split(" ")[0]; return t ? "<p><b>" + esc(t) + "</b></p>" : null; });
			const items = body.map((r) => r.slice(1).filter((x) => flat(x)).map(show));
			if (heads.some((x) => !x) || items.some((x) => !x.length || x.some((y) => !y))) return null;
			return done(this.#embeddedColumns(heads.map((h, i) => ({ head: h, items: items[i] })), [], c));
		}
		// pairs: the last column is what is dragged to the rest of its row
		if (!(bundle._said && /\bmemory|\bflip/i.test(ask)) && (re("\\bdrag|\\bdrop|\\bmatch|\\bmuddle").test(ask) || (width === 2 && head.every((h) => /\bchunk$/i.test(h)))) && (width === 2 || (width === 3 && /picture|image/i.test(head[0]))) && body.length >= 3 && body.length <= 10) {
			const last = body.map((r) => flat(cell(r, width - 1)));
			if (body.every((r) => [...Array(width).keys()].every((k) => flat(cell(r, k)))) && new Set(last).size === last.length && !last.some((x) => tick.test(x) || /\s\/\s/.test(x) || (bundle._said && /^(?:\p{L}\s+){2,}\p{L}$|\bletter\b/iu.test(x)))) {
				const lead = body.map((r) => r.slice(0, width - 1).map(show)), drag = body.map((r) => show(cell(r, width - 1)));
				if (!lead.flat().some((x) => !x) && !drag.some((x) => !x)) return done([c.match.open, ...lead.map((x) => fill(c.match.question, { x: x.join("\n") })), c.match.mid,
					...drag.map((_, i) => fill(c.column.drop, { n: i + 1 })), c.match.drag_open, ...drag.map((x, i) => fill(c.column.drag, { n: i + 1, x })), c.match.close].join("\n"));
			}
		}
		names.length = 0;
		if (re("\\bword\\s*-?\\s*select|\\bcarousel|\\bslide").test(ask)) return null;
		for (const [p, type] of c.named) if (re(p).test(ask) && typeof build === "function") { const html = build(type, block); return html ? done(html) : null; }
		return null;
	}

	/**
	 * The same table shapes where a bilingual section holds the table itself, outside any captured interactive: its
	 * instructions stand on the page already, and its request is on its own marker row or in the table before it
	 * (embedded_tables.loose; env EMBLOOSE_OFF). Null leaves the table to its hand-off box.
	 */
	static EmbeddedLoose(block, ask, run, norm) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.embedded_tables?.loose;
		if (!block || !c?.enabled || (typeof process !== "undefined" && process.env && process.env[c.env])) return null;
		const bundle = { type: "interactive", openerItems: [{ type: "tag", text: "interactive " + String(ask || block._embAsk || "") }], tables: [block], memberItems: [], _said: true };
		return this.EmbeddedTable(bundle, run, norm, null);

	}

	/** Whether the next table of the section is the task the marker table at item j asks for, and builds. */
	static #embeddedNext(items, j, run, norm, block) {
		for (let k = j + 1; k < (items?.length ?? 0); k++) {
			const x = items[k];
			if (x?.type === "black" && !String(x.text ?? "").trim()) continue;
			if (x?.type !== "table" || x.consumedBy !== undefined) return false;
			const ask = (block.rows ?? []).slice(0, 1).flat().join(" ") + " " + this.#askText(block);
			if (this.EmbeddedLoose(x.block, ask, run, norm) === null) return false;
			x.block._embAsk = ask;
			return true;
		}
		return false;
	}

	/** An activity whose one table holds its instructions and its task goes on inside the activity box straight over it (embedded_tables). */
	static EmbeddedJoin(html) {
		if (typeof html !== "string" || !html.includes("<!--cv2-emb-->")) return html;
		const over = /(<div class="activity)("[^>]*>(?:(?!<div class="activity["\s])[\s\S])*?)<\/div>\s*<\/div>\s*<\/div>\s*<\/div>\s*<\/div>\s*<div class="row">\s*<div class="col-md-(?:8|12) col-12">\s*<!--cv2-emb-->([\s\S]*?)<!--\/cv2-emb-->/g;
		return html.replace(over, (m, a, b, x) => (/^"[^>]*>\s*<div class="row">\s*<div class="col-12">/.test(b) && (b.match(/<div\b/g) ?? []).length - (b.match(/<\/div>/g) ?? []).length === 2 ? a + " interactive" + b + "\n" + x + "\n</div>\n</div>\n</div>" : m)).replace(/<!--\/?cv2-emb-->/g, "");
	}

	/** Each small activity of a set on its own slide. */
	static #embeddedSlides(html, c) {
		const q = DataService.Data.EmitTemplates.elements.dual_language.row_quiz.drag;
		if (!html.startsWith(q.open + "\n" + q.row_open)) return html;
		const inner = html.slice(q.open.length + 1, html.lastIndexOf(q.close)).split("\n" + q.row_open + "\n").map((x, i) => (i ? x : x.slice(q.row_open.length + 1)));
		const tail = html.slice(html.lastIndexOf(q.close) + q.close.length);
		if (inner.length < 2 || inner.some((x) => (x.match(/<div\b/g) ?? []).length + 1 !== (x.match(/<\/div>/g) ?? []).length)) return html;
		return [c.slides.open, ...inner.map((x) => c.slides.item + "\n" + x.trimEnd()), c.slides.close].join("\n") + tail;
	}

	static #embeddedGaps(line, words, q) {
		const n = words.length, at = words.map((_, i) => (i + Math.ceil(n / 2)) % n);   // the tiles never stand in the sentence's own order
		return [q.drag_open, Utils.FillTemplate(q.line, { text: line }), q.tiles_open, ...at.map((i) => Utils.FillTemplate(q.tile, { n: i + 1, text: Utils.EscapeHtml(words[i]) })), q.drag_close].join("\n");
	}

	/** One box for the right items, the others left out of it. */
	static #embeddedBox(items, c) {
		const right = items.filter((x) => x.right);
		if (!right.length || right.length === items.length) return null;
		return this.#embeddedColumns([{ head: "", items: right.map((x) => x.html), same: true }], items.filter((x) => !x.right).map((x) => x.html), c, items);
	}

	static #embeddedColumns(cols, spare, c, order) {
		const fill = Utils.FillTemplate, k = c.column;
		return [k.open, ...cols.map((x, i) => fill(k.col, { head: x.head, drops: x.items.map(() => fill(k.drop, { n: i + 1 })).join("\n") })), k.mid,
			...(order ? order.map((x) => fill(k.drag, { n: x.right ? 1 : 2, x: x.html })) : [...cols.flatMap((x, i) => x.items.map((y) => fill(k.drag, { n: i + 1, x: y }))), ...spare.map((y) => fill(k.drag, { n: cols.length + 1, x: y }))]), k.close].join("\n");
	}

	/** Whether the next table of the section builds as a row quiz: the box repeating the request over it is then not needed. */
	static #rowQuizNext(items, j, run, norm, ask) {
		for (let k = j + 1; k < (items?.length ?? 0); k++) {
			const x = items[k];
			if (x?.type === "black" && !String(x.text ?? "").trim()) continue;
			if (x?.type !== "table" || x.consumedBy !== undefined) return false;
			x.block._rowQuizAsk = ask;
			return !!this.#rowQuiz(x.block, run, norm, ask);
		}
		return false;
	}

	static #pairRows(block, run, fromRow, norm) {
		const rows = block?.rows ?? [];
		if (!rows.length || !Array.isArray(rows[0]) || rows[0].length < 2) return [];
		const key = fromRow === undefined ? this.#answerKeyQuiz(block, run, norm) : null;
		if (key) { block._answerKeyBuilt = true; return [key]; }
		// a widget's data table has no reo / English pairs to unfold: the caller keeps it whole in its hand-off box
		if (fromRow === undefined && this.#isWidgetDataTable(block)) return [];
		// A [H2] Lesson N opener passes fromRow explicitly to SKIP its own title row
		// (that row is rendered separately, as a bare col-md-8 <h2>, by
		// bilingualLessonTitleHtml below); every other caller just uses the default
		// header-skip rule — skip row 0 when it's the English|Māori header, else start
		// from row 0.
		// the introduction table's own label row is the writer's table name, not learner text (dual_language.intro_label_row; env INTROLABEL_OFF)
		const ilr = DataService.Data.EmitTemplates.elements?.dual_language?.intro_label_row;
		const ilrOn = !!ilr && ilr.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[ilr.env ?? "INTROLABEL_OFF"]);
		const labelRow = ilrOn && fromRow === undefined && new RegExp(ilr.match, "i").test(String(rows[0]?.[0] ?? "").replace(/\*/g, "").trim());
		const start = (fromRow !== undefined) ? fromRow : (this.bilingualHeader(block) || labelRow ? 1 : 0);
		// When section grouping (the "keystone" holistic-nesting feature — see
		// bilingualSection below) is ON, INTERLEAVE reo/eng PER ELEMENT instead of per
		// row (Māori then English for each parallel paragraph — reo, eng, reo, eng —
		// matching the human build's own element order) and STRIP the standalone
		// "Activity NX:" label line (its number is lifted onto the box's own number=
		// attribute instead). This whole per-element interleave is gated behind
		// section_grouping being enabled, so bilingualTable's plain standalone unfold
		// (used when there's no section grouping at all) stays exactly as it was
		// before section grouping existed, whenever section grouping is switched off.
		const scfg = DataService.Data.EmitTemplates.elements?.dual_language?.section_grouping;
		const interleave = !!scfg && scfg.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.REONEST_OFF);
		const out = [];
		const pv = this.#proverbCfg();   // null when off
		const fc = this.#faceCardCfg();   // null when off
		for (let r = start; r < rows.length; r++) {
			// THE CARD TABLE WHOSE HEADER NAMES THE FACES: the header row (with the lone [Flipcard] row before it) and the card
			// rows under it are one flip-card set, not English | Māori prose. Data dual_language.face_cards; env REOFACECARD_OFF.
			if (fc) {
				const set = this.#faceCardSet(rows, r, run, norm, block, fc);
				if (set) { out.push(set.html); if (block) block._faceCardsBuilt = true; r = set.end; continue; }
			}
			// KB 07B "Whakatauki / Proverb": a `[H1] Proverb ║ [H1] Whakataukī` heading row is dropped and the
			// NEXT row renders as ONE div.whakatauki (proverb + author inside, commentary after). Data
			// dual_language.proverb_box; env PROVERBBOX_OFF.
			if (pv && r + 1 < rows.length && this.#isProverbHead(rows[r], pv)) {
				const box = this.#proverbBox(rows[r + 1], run, norm, pv);
				if (box) { out.push(...box); r++; continue; }
			}
			// an alert typed as a row of the content table: the tag row and the [Body] row under it are one alert box
			// (dual_language.row_callout; env REOROWALERT_OFF)
			const rowAlert = this.#rowCallout(rows, r, run, norm, block);
			if (rowAlert) { out.push(rowAlert); r++; continue; }
			const reoCell = rows[r][1], engCell = rows[r][0];   // col-2 = Māori, col-1 = English
			const R = this.bilingualSplit(reoCell, run, norm, block?.wtPage, block?.links);
			const E = this.bilingualSplit(engCell, run, norm, block?.wtPage, block?.links);
			if (interleave) {
				// KB 07B: the writer's BARE SECTION-ID heading (`[H1] 1.1`) is the
				// section's activity NUMBER, never a heading — the gold never ships a bare-id
				// heading. Strip it here, the same point that drops the "Activity NX:" label.
				const secIdRe = this.sectionIdStripRe();
				// The writer's COURSE-CODE heading (`[H1] TRR900`) is dropped at the same
				// point — the gold never ships a bare-code heading on a Bilingual page.
				const codeRe = this.courseCodeStripRe();
				const strip = (arr) => arr.filter((h) => {
					const t = String(h).replace(/<[^>]+>/g, "").trim();
					if (codeRe && /^\s*<h[1-6][\s>]/i.test(String(h)) && codeRe.test(t)) return false;
					return !this.actLabelRe.test(t) && !(secIdRe && secIdRe.test(t));
				});
				const Rt = strip(R.text), Et = strip(E.text);
				const n = Math.max(Rt.length, Et.length);
				// Data dual_language.media_in_place; env REOMEDIAPOS_OFF: the media
				// embeds go back IN PLACE — each one before the paragraph pair its cell position
				// names (counted on the stream it came from, after the same strip) — rather than
				// after every paragraph of the row. The human interleaves them.
				const mip = this.#mediaInPlaceOn();
				const useR = R.media.length > 0, src = useR ? R : E;
				// the dropbox button typed in the other cell rides with the chosen cell's media (dual_language.dropbox_button)
				this.#adoptOtherDropbox(src, useR ? E : R, this.#dropboxCfg());
				let before = null;
				if (mip && src.mediaPos && src.media.length) {
					const kept = [];   // kept[i] = stripped index of the i-th original text element
					let c = 0;
					for (const h of src.text) { kept.push(c); if (strip([h]).length) c++; }
					before = src.mediaPos.map((p) => (p < kept.length ? kept[p] : c));
				}
				// with the general rule off, a carousel built from the cell still goes back where the writer typed it
				// (dual_language.carousel_tag.in_place; env REOCAROUSELPOS_OFF), as does an embed its own rule marks
				// (mediaHere — dual_language.pdf_button.in_place) — the other embeds stay after the text
				let placed = null;
				if (!before && src.mediaPos && src.media.length) {
					const cc = this.#carouselCfg();
					const here = (m, i) => (cc && cc.inPlace && String(m).startsWith(cc.open)) || !!src.mediaHere?.[i];
					if (src.media.some(here)) {
						const kept = [];
						let c = 0;
						for (const h of src.text) { kept.push(c); if (strip([h]).length) c++; }
						placed = src.media.map((m, i) => (here(m, i)
							? (src.mediaPos[i] < kept.length ? kept[src.mediaPos[i]] : c) : -1));
					}
				}
				const done = new Set();
				let mi = 0;
				for (let k = 0; k < n; k++) {
					if (before) while (mi < src.media.length && before[mi] <= k) out.push(src.media[mi++]);
					else if (placed) for (let i = 0; i < placed.length; i++) if (placed[i] >= 0 && placed[i] <= k && !done.has(i)) { out.push(src.media[i]); done.add(i); }
					if (k < Rt.length) out.push(this.langAttr(Rt[k], "reo"));   // Māori element FIRST
					if (k < Et.length) out.push(this.langAttr(Et[k], "eng"));   // English element SECOND
				}
				if (before) { while (mi < src.media.length) out.push(src.media[mi++]); continue; }
				if (placed) { src.media.forEach((m, i) => { if (!done.has(i)) out.push(m); }); continue; }
			} else {
				for (const p of R.text) out.push(this.langAttr(p, "reo"));   // Māori text FIRST
				for (const p of E.text) out.push(this.langAttr(p, "eng"));   // English text SECOND
			}
			const chosen = R.media.length ? R : E;                         // media ONCE (un-paired)
			this.#adoptOtherDropbox(chosen, chosen === R ? E : R, this.#dropboxCfg());
			for (const m of chosen.media) out.push(m);
		}
		return out;
	};

	/**
	 * Reads the `[H1] N.M` decimal section number out of a table, if this
	 * table is the one that OPENS a bilingual lesson section.
	 *
	 * HOW: robust to the writer's `**bold**` / red-text cell markers; the
	 * number sits in the first content row (right after an English|Māori
	 * header row, if there is one), so only the leading few rows are
	 * scanned rather than the whole table.
	 *
	 * @param {Object} block - a table block
	 * @returns {string|null} the section number (e.g. "1.2"), or null when this table doesn't open a section
	 */
	static bilingualSectionNum(block) {
		const rows = block?.rows ?? [];
		if (!rows.length || !Array.isArray(rows[0]) || rows[0].length < 2) return null;
		const strip = (s) => String(s ?? "").replace(/🔴|\[\/?RED TEXT\]/g, "").replace(/\*/g, "");
		for (let r = 0; r < Math.min(rows.length, 3); r++) {
			for (const c of (rows[r] || [])) {
				const m = strip(c).match(this.sectionNumRe);
				if (m) return m[1];
			}
		}
		return null;
	};

	/**
	 * KB 07B — the `section_grouping.section_id_number` data block,
	 * or null when the feature is off (data `enabled:false` or env REOSECID_OFF).
	 * The bilingual writer's bare `[H1] N.M` section id is the section's activity
	 * NUMBER (decimal, the KB's preferred form), never a heading.
	 *
	 * @returns {Object|null} the config block, or null when off
	 */
	static sectionIdNumberCfg() {
		const cfg = DataService.Data.EmitTemplates.elements?.dual_language?.section_grouping?.section_id_number;
		if (!cfg || cfg.enabled === false) return null;
		const env = cfg.env || "REOSECID_OFF";
		if (typeof process !== "undefined" && process.env && process.env[env]) return null;
		return cfg;
	};

	/**
	 * The regex that recognises a rendered heading whose WHOLE text is a bare
	 * section id (`1.1`, `2.3:`), from `section_id_number.id_pattern`; null when
	 * the feature is off or `strip_heading` is false.
	 *
	 * @returns {RegExp|null}
	 */
	static sectionIdStripRe() {
		const cfg = this.sectionIdNumberCfg();
		if (!cfg || cfg.strip_heading === false) return null;
		return new RegExp(cfg.id_pattern || "^\\s*(\\d{1,2}\\.\\d{1,2})\\s*[:.]?\\s*$");
	};

	/**
	 * The regex that recognises a rendered
	 * HEADING whose whole text is a course / module code (`TRR900`), from
	 * `section_grouping.course_code_heading.code_pattern`; null when the feature
	 * is off (data `enabled:false` or env COURSECODE_OFF). Only headings are
	 * dropped — a paragraph that happens to be a code stays.
	 *
	 * @returns {RegExp|null}
	 */
	static courseCodeStripRe() {
		const cfg = DataService.Data.EmitTemplates.elements?.dual_language?.section_grouping?.course_code_heading;
		if (!cfg || cfg.enabled === false) return null;
		const env = cfg.env || "COURSECODE_OFF";
		if (typeof process !== "undefined" && process.env && process.env[env]) return null;
		return new RegExp(cfg.code_pattern || "^\\s*[A-Z]{2,6}\\d{3}\\s*[:.]?\\s*$");
	};

	/**
	 * Reads the lesson number out of a table, if this table OPENS a
	 * `[H2] (Lesson|Hei Mahi|Ngohe) N` lesson activity (an alternative
	 * section-opener style used by some bilingual module families,
	 * alongside the `[H1] N.M` style bilingualSectionNum reads above).
	 *
	 * HOW: the lesson heading sits in the FIRST content row (right after
	 * an English|Māori header row, if there is one) — ONLY that row is
	 * scanned, so a "Lesson N" mention appearing somewhere DEEPER inside
	 * the table can never be mistaken for a real section opener. Robust
	 * to the writer's `**bold**` / red-text cell markers. Data
	 * section_grouping.lesson_heading.pattern.
	 *
	 * @param {Object} block - a table block
	 * @returns {number|null} the lesson number, or null when this table doesn't open a lesson (or the lesson_heading feature is disabled)
	 */
	static bilingualLessonNum(block) {
		const lcfg = DataService.Data.EmitTemplates.elements?.dual_language?.section_grouping?.lesson_heading;
		if (!lcfg || lcfg.enabled === false) return null;
		const rows = block?.rows ?? [];
		if (!rows.length || !Array.isArray(rows[0]) || rows[0].length < 2) return null;
		const re = new RegExp(lcfg.pattern || "\\[\\s*h2\\s*\\]\\s*(?:lesson|hei\\s*mahi|ngohe)\\s+(\\d+)", "i");
		const strip = (s) => String(s ?? "").replace(/🔴|\[\/?RED TEXT\]/g, "").replace(/\*/g, "");
		const start = this.lessonRowIndex(block);
		for (const c of (rows[start] || [])) {
			const m = strip(c).match(re);
			if (m) return parseInt(m[1], 10);
		}
		return null;
	};

	/**
	 * The row of a lesson table that carries the lesson heading: the first content row, or the one after the writer's
	 * course-code row (data section_grouping.lesson_heading.after_code_row; env LESSONCODEROW_OFF).
	 *
	 * @param {Object} block - a table block
	 * @returns {number} the row index to read the lesson heading from
	 */
	static lessonRowIndex(block) {
		const start = this.bilingualHeader(block) ? 1 : 0;
		const c = DataService.Data.EmitTemplates.elements?.dual_language?.section_grouping?.lesson_heading?.after_code_row;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "LESSONCODEROW_OFF"])) return start;
		const rows = block?.rows ?? [];
		const cells = Array.isArray(rows[start]) ? rows[start] : [];
		const strip = (s) => String(s ?? "").replace(/🔴|\[\/?RED TEXT\]/g, "").replace(/\*/g, "");
		const re = new RegExp(c.code_cell_pattern, "i");
		return cells.length >= 2 && rows.length > start + 1 && cells.slice(0, 2).every((x) => re.test(strip(x))) ? start + 1 : start;
	};

	/**
	 * Renders a `[H2] Lesson N` opener's TITLE row as a bare
	 * `row > col-md-8 > <h2 reo>{Māori}</h2><h2 eng>{English}</h2>`, kept
	 * OUTSIDE the activity box that follows it — the human build keeps the
	 * lesson title ungrouped, at its own configured heading level, rather
	 * than nesting it inside the section's box.
	 *
	 * HOW: the heading level is FORCED onto the rendered `<h#>` tags so
	 * that the site-wide automatic heading re-levelling pass (which can
	 * otherwise demote headings based on document structure) can never
	 * push this title below the human's expected `<h2>`.
	 *
	 * @param {Object} block - the table block that opens the lesson
	 * @param {number} rowIdx - which row holds the title (the header row is already skipped by the caller)
	 * @param {ConversionRun} run - the current run
	 * @param {TagNormaliser} norm - resolves any `[Tag]` markers in the title cells
	 * @returns {string} the rendered title wrapper HTML, or "" when the row is empty
	 */
	static bilingualLessonTitleHtml(block, rowIdx, run, norm) {
		const row = (block?.rows ?? [])[rowIdx];
		if (!Array.isArray(row) || row.length < 2) return "";
		const lvl = DataService.Data.EmitTemplates.elements?.dual_language?.section_grouping?.lesson_heading?.title_level || 2;
		// KB 07D (data lesson_heading.pin_title, env LESSONPIN_OFF): the forced level alone would not survive
		// ContentConverter.#relevelHeadings (the title ranks as the page's shallowest heading → h3); the writer-digit
		// marker pins it there (the pass strips the marker)
		const pc = DataService.Data.EmitTemplates.elements?.dual_language?.section_grouping?.lesson_heading?.pin_title;
		const pin = !!pc && pc.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[pc.env ?? "LESSONPIN_OFF"]);
		const force = (h) => {
			const s = String(h)
				.replace(/^(\s*<)h[1-6]\b/i, `$1h${lvl}`)
				.replace(/<\/h[1-6]>(\s*)$/i, `</h${lvl}>$1`);
			return pin ? s.replace(/^(\s*<h[1-6])\b/i, `$1 data-wd="${lvl}"`) : s;
		};
		const R = this.bilingualSplit(row[1], run, norm), E = this.bilingualSplit(row[0], run, norm);
		const out = [];
		for (const p of R.text) out.push(this.langAttr(force(p), "reo"));   // Māori FIRST
		for (const p of E.text) out.push(this.langAttr(force(p), "eng"));   // English SECOND
		if (!out.length) return "";
		return `<div class="row">\n<div class="col-md-8 col-12">\n${out.join("\n")}\n</div>\n</div>`;
	};

	/**
	 * Returns the next RESEQUENCED activity letter (A, B, C, D…) for a box
	 * in lesson `lessonNum`.
	 *
	 * WHY: the human build numbers a lesson's activities sequentially
	 * WITHIN that lesson (1st activity = A, 2nd = B, …), discarding
	 * whatever irregular letters the writer originally used in the
	 * Writers Template (a writer might jump from "1A" straight to "1E" to
	 * "1H"). This keeps a running counter per (run, lessonNum) pair so
	 * repeated calls for the same lesson keep advancing through the
	 * alphabet correctly.
	 *
	 * @param {ConversionRun} run - the current run (the counter is stored on it)
	 * @param {number} lessonNum - which lesson this activity belongs to
	 * @returns {string} the next letter, "A" through "Z" (capped at Z past the 26th activity in one lesson)
	 */
	static reoLessonLetter(run, lessonNum) {
		if (!run._reoLessonSeq) run._reoLessonSeq = {};
		const n = run._reoLessonSeq[lessonNum] = (run._reoLessonSeq[lessonNum] || 0) + 1;
		return String.fromCharCode(64 + Math.min(n, 26));   // 1->A, 2->B, …
	};

	/**
	 * BILINGUAL SECTION GROUPING — the "keystone" holistic-nesting build
	 * that turns a run of separate, disconnected bilingual tables into ONE
	 * properly nested lesson-section box, matching how the human build
	 * structures a Te Reo lesson.
	 *
	 * WHY THIS EXISTS: the human build wraps every Te Reo lesson SECTION
	 * (opened either by a `[H1] N.M` decimal sub-section number, or by a
	 * `[H2] Lesson N` heading — see below) in ONE consistent nested
	 * structure:
	 *   `row > col-md-8 col-12 > div.activity > row > col-12 >
	 *    { heading + reo/eng prose + audioImage grid + the widget }`
	 * Rendering each table in a section as its own flat, standalone row
	 * (the naive approach) produces the right CONTENT but the wrong SHAPE
	 * — everything ends up at the wrong nesting depth compared to the
	 * human build. This method is what assembles the correct nested shape.
	 *
	 * HOW IT WORKS: once triggered by a section-opening table, it GATHERS
	 * every following item that belongs to the same section — bilingual
	 * content tables (unfolded via bilingualRows), audioImage phonics
	 * grids, a captured interactive-widget bundle (folded down to ONE cv2
	 * placeholder marker, and the normal widget-bundle rendering path is
	 * told to skip it so it doesn't ALSO get rendered separately), and
	 * plain black prose — STOPPING as soon as it hits the next section
	 * opener, a standalone callout box (which gets its own box instead),
	 * a phase break, or any item type it doesn't recognise. Once gathering
	 * stops, the FLAT list of gathered content is wrapped in the human's
	 * nesting: a section that ended up holding a real interactive widget
	 * becomes `div.activity interactive`; a section that's just prose/media
	 * becomes a bare grouped `col-md-8` column instead (no activity box at
	 * all, since the human build only boxes sections that need one).
	 *
	 * TWO WAYS A SECTION CAN OPEN:
	 *   1. A `[H1] N.M` decimal sub-section number (the original,
	 *      most-common trigger).
	 *   2. (When section_grouping.lesson_heading is enabled, env toggle
	 *      REOLESSON_OFF) A `[H2] Lesson N` heading, used by a different
	 *      family of bilingual modules that structures lessons this way
	 *      instead. In this case the lesson TITLE is split out and
	 *      rendered as a bare, ungrouped `col-md-8 <h2>` (via
	 *      bilingualLessonTitleHtml above); the activity content gathers
	 *      into the box starting from the row AFTER the title; the box's
	 *      number= attribute is resequenced as `{lessonNum}{A,B,C…}` (via
	 *      reoLessonLetter above); and gathering also stops at the NEXT
	 *      `[H2] Lesson N` heading, so a trailing alert/"Finished" section
	 *      correctly falls outside the box rather than being swallowed
	 *      into it.
	 * The two trigger styles are mutually exclusive by construction (a
	 * table can't match both patterns), so there's never any ambiguity
	 * about which family a given module belongs to.
	 *
	 * @param {Object[]} bodyItems - the page's flat list of parsed body items
	 * @param {number} i - index of the candidate section-opening item
	 * @param {ConversionRun} run - the current run
	 * @param {Object[]} bundles - captured interactive-widget bundles (indexed by consumedBy)
	 * @param {TagNormaliser} norm - resolves any `[Tag]` markers found in cells
	 * @param {Function} [handoff] - (bundle) => the converter's standard hand-off box HTML for a consumed bundle
	 * @returns {{html: string, next: number}|null} the rendered section HTML plus the index to resume scanning from, or null when item `i` doesn't open a section (or the feature is disabled)
	 */
	static bilingualSection(bodyItems, i, run, bundles, norm, handoff = null) {
		const cfg = DataService.Data.EmitTemplates.elements?.dual_language;
		const scfg = cfg && cfg.section_grouping;
		if (!scfg || scfg.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env.REONEST_OFF)) return null;
		const it0 = bodyItems[i];
		if (!it0 || it0.type !== "table") return null;
		// This table can open a section in EITHER of two ways: the original [H1] N.M
		// keystone style, or (only when lesson_heading is enabled and there's no
		// [H1] N.M match) the [H2] Lesson N lesson-activity style used by a different
		// family of bilingual modules. The two opener markers are disjoint, so a
		// table can never be mistaken for both at once.
		const lessonOn = scfg.lesson_heading && scfg.lesson_heading.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.REOLESSON_OFF);
		const isH1 = this.bilingualSectionNum(it0.block) !== null;
		const lessonNum = (lessonOn && !isH1) ? this.bilingualLessonNum(it0.block) : null;
		const openedByLesson = lessonNum !== null;
		if (!isH1 && !openedByLesson) return null;
		const guardOn = cfg.content_table_guard && cfg.content_table_guard.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.REOTABLE_OFF);
		// A [H2] Lesson N opener renders its TITLE as a bare col-md-8 <h2>, OUTSIDE
		// the activity box (see bilingualLessonTitleHtml above); the activity content
		// itself is gathered starting from the row AFTER the title row (openerFromRow).
		let titleHtml = "", openerFromRow;
		if (openedByLesson) {
			const tstart = this.lessonRowIndex(it0.block);
			titleHtml = this.bilingualLessonTitleHtml(it0.block, tstart, run, norm);
			openerFromRow = tstart + 1;
		}
		const inner = [];
		// the side alerts whose words are the table after their tag (callouts.side_alert_table_body) — the side column
		// beside the section's main column
		const sideBoxes = [];
		const sat = DataService.Data.EmitTemplates.callouts?.side_alert_table_body;
		const satOn = !!sat && sat.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[sat.env ?? "SIDEALERTTABLE_OFF"]);
		let journalHtml = "";   // the learning-journal note set out after the box (journal_note_after_box)
		let hasWidget = false;   // a TRUE interactive widget → the section is a div.activity (selective)
		let number = null;       // the "Activity NX:" number → the box's number= attr
		let j = i;
		for (; j < bodyItems.length; j++) {
			const nx = bodyItems[j];
			if (j > i) {   // a section never stops on its own opener row
				if (nx.type === "phasebreak") break;
				// A [H2] Lesson N box ends at the lesson's own closing callout (e.g. a
				// "Remember" alert box, which arrives as a CONTAINER_OPEN tag rather than
				// a table), so that alert plus any "Finished" tail content that follows it
				// render OUTSIDE the activity box, matching the human build. This check is
				// scoped to the lesson-heading style only — the original [H1] N.M keystone
				// style is untouched by it.
				if (openedByLesson && nx.type === "tag" && nx.consumedBy === undefined
					&& nx.parse?.primary?.directive === "CONTAINER_OPEN") break;
				// … and at the same closing alert when the writer's lesson table held a table: it arrives as the table's continuation
				if (openedByLesson && nx.type === "table" && nx.consumedBy === undefined && this.#closingContinuation(nx.block, norm)) break;
				// … and at the learning-journal note typed as its own table after the box's widget (section_grouping.journal_note_after_box;
				// env JOURNALNOTEOUT_OFF): the published page sets it out after the box
				const jAt = hasWidget && nx.type === "table" && nx.consumedBy === undefined ? this.journalNoteTable(nx.block) : -1;
				if (jAt >= 0) {
					// the note renders after the box as its own paired lines, its heading at the rule's level; when the writer typed
					// the next lesson's heading on in the same table, those rows stay to open the next section
					const rows = nx.block.rows ?? [];
					const cut = this.#nextLessonRow(nx.block, jAt);
					const jr = this.bilingualRows(cut > 0 ? { ...nx.block, rows: rows.slice(0, cut) } : nx.block, run, undefined, norm);
					if (jr.length && cut > 0) {
						const lvl = DataService.Data.EmitTemplates.elements?.dual_language?.section_grouping?.journal_note_after_box?.heading_level ?? 4;
						journalHtml = `<div class="row">\n<div class="col-md-8 col-12">\n${jr.join("\n").replace(/<(\/?)h[2-6]\b/g, `<$1h${lvl}`)}\n</div>\n</div>`;
						nx.block = { ...nx.block, rows: (jAt > 0 ? rows.slice(0, jAt) : []).concat(rows.slice(cut)) };
					} else if (jr.length) {
						const lvl = DataService.Data.EmitTemplates.elements?.dual_language?.section_grouping?.journal_note_after_box?.heading_level ?? 4;
						journalHtml = `<div class="row">\n<div class="col-md-8 col-12">\n${jr.join("\n").replace(/<(\/?)h[2-6]\b/g, `<$1h${lvl}`)}\n</div>\n</div>`;
						nx._consumed = true;
						j++;
					}
					break;
				}
				// Also stop at the next section opener of EITHER style — another [H1] N.M
				// table, a standalone callout table (which gets its own box instead), or
				// (when the lesson-heading style is on) the next [H2] Lesson N table.
				if (nx.type === "table" && nx.consumedBy === undefined
					&& (this.bilingualSectionNum(nx.block) || this.isCalloutTable(nx.block, norm)
						|| (lessonOn && this.bilingualLessonNum(nx.block) !== null))) break;
			}
			// capture the activity NUMBER ("1A") from the first "Activity NX:"/"Ngohe NX:" the section carries
			// (the [H1] N.M keystone path only — a [H2] Lesson N box gets its resequenced number below)
			if (!openedByLesson && number === null && nx.block) { const an = this.reoActivityNumFromBlock(nx.block); if (an) number = an; }
			// a consumed widget bundle → ONE cv2 marker; the section IS a true activity (box it);
			// suppress the bundle (the bundle path skips it)
			if (nx.consumedBy !== undefined) {
				const b = bundles && bundles[nx.consumedBy];
				if (b && !b._emitted) {
					b._emitted = true;
					// The bundle takes the converter's STANDARD hand-off box (banner, the
					// data-cv2-index its _interactives.txt entry names, every member dumped) instead of
					// contentTable(<first member>) — an EMPTY <table> when the writer's [Activity: Embedded]
					// tag line leads. Data section_grouping.bundle_handoff; env BILHANDOFF_OFF.
					const hoCfg = scfg.bundle_handoff;
					const hoOn = typeof handoff === "function" && !!hoCfg && hoCfg.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env.BILHANDOFF_OFF);
					const box = hoOn ? handoff(b) : null;
					// the section's own prose rows at the head of the bundle's first member table render before the
					// box (data section_grouping.bundle_handoff.lead_prose; env BILHANDOFFLEAD_OFF)
					const lp = hoOn && hoCfg.lead_prose;
					if (lp && lp.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env[lp.env ?? "BILHANDOFFLEAD_OFF"])) {
						const tb = (b.tables && b.tables[0])
							|| ((b.memberItems || []).find((m) => m && m.type === "table" && m.block) || {}).block;
						// the writer's one-cell [Activity: Embedded] marker row may open the table: the prose rows follow it
						const from = tb ? this.#leadMarkerRows(tb, lp) : 0;
						const k = tb ? this.#leadProseRows(from ? { ...tb, rows: tb.rows.slice(from) } : tb, lp) : 0;
						if (k > 0) inner.push(...this.bilingualRows({ ...tb, rows: tb.rows.slice(from, from + k) }, run, 0, norm));
					}
					inner.push(box || `<div class="cv2-interactive bilingual-unbuilt">\n${TablesAndGrids.contentTable(nx.block, run, true, norm)}\n</div>`);
					hasWidget = true;
				}
				continue;   // a member of an already-emitted bundle renders nothing here
			}
			if (nx.type === "table") {
				// An audioImage PHONICS GRID is rendered, but does NOT by itself make the
				// section into a boxed "activity" — the human build leaves an
				// audioImage-only or prose-only section as a BARE col-md-8 column with no
				// box around it. This is the SELECTIVE boxing rule: only a section that
				// genuinely holds a real interactive widget gets the div.activity treatment.
				const aimg = this.bilingualAudioImage(nx.block);
				if (aimg) { inner.push(aimg); continue; }
				// The [H2] Lesson N opener style skips its own title row here (that row was
				// already rendered separately, as the bare <h2> built above).
				const r = this.bilingualRows(nx.block, run, (j === i) ? openerFromRow : undefined, norm);
				if (r.length) {
					inner.push(...r);
					// a content table that REFERENCES an interactive inline → keep a cv2 marker AND box
					// the section (the human builds that widget inside the div.activity).
					if (nx.block._faceCardsBuilt) hasWidget = true;   // the built card set is the section's widget
					if (guardOn && this.embeddedWidgetRe.test(this.#widgetText(nx.block))) {
						hasWidget = true;
						if (this.#rowQuizNext(bodyItems, j, run, norm, this.#askText(nx.block))) continue;
						inner.push(this.UnbuiltBox(`<p style="color: #d9480f; font-weight: bold">⚙ INTERACTIVE (un-built) — bilingual widget embedded in the content table; develop from the source table.</p>`,
							nx.block, run, "a widget the bilingual content table names inline — the table below is its source"));
						hasWidget = true;
					}
					continue;
				}
				// a non-bilingual DATA table (audio-item list, word bank) → a cv2 marker; on its own it does
				// NOT box the section (it is a widget's data, normally captured with its bundle) — a table with the writer's
				// red field labels is the section's widget itself, and boxes it (dual_language.widget_data_table).
				// A table the writer's [Activity: Embedded] marker row opens is an activity too: its heading and instruction
				// rows render before the box (section_grouping.bundle_handoff.lead_prose.marker_row; env BILLEADMARKER_OFF).
				const mlp = scfg?.bundle_handoff?.lead_prose;
				const mFrom = mlp && mlp.enabled !== false ? this.#leadMarkerRows(nx.block, mlp) : 0;
				if (mFrom) {
					const mk = this.#leadProseRows({ ...nx.block, rows: nx.block.rows.slice(mFrom) }, mlp);
					if (mk > 0) inner.push(...this.bilingualRows({ ...nx.block, rows: nx.block.rows.slice(mFrom, mFrom + mk) }, run, 0, norm));
					hasWidget = true;
				}
				const answerKey = this.#answerKeyQuiz(nx.block, run, norm);
				if (answerKey) { inner.push(answerKey); hasWidget = true; continue; }
				const rowQuiz = this.#rowQuiz(nx.block, run, norm, nx.block._rowQuizAsk ?? "");
				if (rowQuiz) { inner.push(rowQuiz); hasWidget = true; continue; }
				if (mFrom && this.#rowQuizNext(bodyItems, j, run, norm, this.#askText(nx.block))) continue;
				const own = this.EmbeddedLoose(nx.block, nx.block._rowQuizAsk, run, norm);
				if (own) { inner.push(own); hasWidget = true; continue; }
				if (mFrom && this.#embeddedNext(bodyItems, j, run, norm, nx.block)) continue;
				inner.push(this.UnbuiltBox(TablesAndGrids.contentTable(nx.block, run, true, norm), nx.block, run,
					"a data table in a bilingual section (an audio-item list, a word bank) — kept raw"));
				if (this.#isWidgetDataTable(nx.block)) hasWidget = true;
				continue;
			}
			if (nx.type === "black") {
				if (String(nx.text || "").trim())
					for (const h of ListsAndRuns.renderBlackText(nx.text, run, nx.block?.links)) inner.push(h);
				continue;
			}
			if (nx.type === "tag") {
				// a side alert with no words of its own whose words are the TABLE after it («[Side Alert]» + the reo / English
				// pair table): that table is the side column's alert box (callouts.side_alert_table_body; env SIDEALERTTABLE_OFF)
				const nt = bodyItems[j + 1];
				if (satOn && (sat.tags ?? []).includes(String(nx.parse?.primary?.tag ?? "")) && !String(nx.blackAfter || "").trim()
					&& nt && nt.type === "table" && nt.consumedBy === undefined && !nt._consumed) {
					const r = this.bilingualRows(nt.block, run, undefined, norm);
					if (r.length && r.join(" ").replace(/<[^>]+>/g, " ").trim()) {
						sideBoxes.push(r.join("\n"));
						nt._consumed = true;
						j++;
						continue;
					}
				}
				// an interior tag (e.g. an [Activity: Embedded] X opener the scanner did NOT consume):
				// suppress the marker (it would leak) but keep its trailing black prose.
				if (String(nx.blackAfter || "").trim())
					for (const h of ListsAndRuns.renderBlackText(nx.blackAfter, run, nx.block?.links)) inner.push(h);
				continue;
			}
			break;   // an unrecognised item ends the section (never silently swallow it)
		}
		if (!inner.length && !titleHtml && !sideBoxes.length) return null;
		// belt-and-braces: mark every absorbed NON-consumed item handled (the caller also jumps i)
		for (let k = i; k < j; k++) if (bodyItems[k] && bodyItems[k].consumedBy === undefined) bodyItems[k]._consumed = true;
		const innerHtml = inner.join("\n");
		// A [H2] Lesson N box RESEQUENCES its activity letter (A, B, C… — see
		// reoLessonLetter above) within each lesson, discarding the writer's own
		// irregular letters; only assigned when a box is actually going to be emitted.
		// a section whose content holds the dropbox upload button is boxed too — the KB's activity dropbox box
		// (dual_language.dropbox_button.box_section; env REODBXBOX_OFF)
		const dbxCfg = this.#dropboxCfg();
		const hasDbx = !!(dbxCfg && dbxCfg.box && dbxCfg.box.mode === "section") && inner.some((h) => this.#isDropbox(h, dbxCfg));
		// a series whose every numbered lesson section is an activity boxes the prose sections too, the closing sections
		// excepted (section_grouping.box_every_section; env REOBOXALL_OFF)
		const bes = scfg?.box_every_section;
		const beOn = !!bes && bes.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[bes.env ?? "REOBOXALL_OFF"]);
		// a [H2] Lesson table whose rows carry the writer's «Activity 1A:» label is that activity, with no widget to say so; the
		// line pair after the label is the box's title (section_grouping.box_every_section.labelled; env REOBOXLABEL_OFF)
		const lblCfg = bes?.labelled;
		const labelled = !hasWidget && !hasDbx && openedByLesson && beOn && !!lblCfg && lblCfg.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[lblCfg.env ?? "REOBOXLABEL_OFF"])
			&& (lblCfg.code_prefixes ?? []).some((p) => String(run.moduleCode ?? "").startsWith(p))
			&& new RegExp(lblCfg.label_pattern, "i").test((it0.block?.rows ?? []).flat().map((c) => String(c ?? "")).join(" ").replace(/\*\*/g, ""));
		const proseBox = labelled || (!hasWidget && !hasDbx && isH1 && beOn
			&& (bes.code_prefixes ?? []).some((p) => String(run.moduleCode ?? "").startsWith(p))
			&& (!new RegExp(bes.skip_heading_pattern, "i").test(inner.slice(0, 4).join(" ").replace(/<[^>]+>/g, " ")) || this.#numberedClosing(bes, inner, it0)))
			|| (!hasWidget && !hasDbx && isH1 && beOn && this.#seriesSection(bes, run, it0));
		const boxed = hasWidget || hasDbx || proseBox;
		if (openedByLesson && boxed) number = `${lessonNum}${this.reoLessonLetter(run, lessonNum)}`;
		// KB 07B: a `[H1] N.M`-opened section that is boxed and carried no
		// "Activity NX:" label takes the writer's own section id as its number= (decimal,
		// the KB's preferred form, as the gold mostly numbers it).
		if (isH1 && boxed && number === null) {
			const sc = this.sectionIdNumberCfg();
			if (sc && sc.number_from_section !== false) {
				const sid = this.bilingualSectionNum(it0.block);
				if (sid) number = sid;
			}
		}
		// SELECTIVE boxing: a section that holds a real interactive widget becomes the
		// human's div.activity box (carrying its number= attribute when the WT gave it
		// an "Activity NX:" number); a section that's just prose/media becomes a bare
		// grouped col-md-8 column with no box at all, matching how the human build
		// leaves a meaningful share of lesson sections un-boxed.
		let body = "";
		// KB 07B / 05B: inside the section BOX a writer [H2] heading renders at the
		// KB's activity level h3 — the heading re-leveller never reaches an activity-anchored
		// heading, so without this the box would keep the writer's h2. Data section_grouping.boxed_heading_level.
		let boxedInner = boxed ? this.boxedHeadingRelevel(innerHtml, run) : innerHtml;
		let boxTail = "";
		if (labelled) {
			boxedInner = boxedInner.replace(/^(\s*)<p reo>([^<]*)<\/p>(\s*)<p eng>([^<]*)<\/p>/, "$1<h3 reo>$2</h3>$3<h3 eng>$4</h3>");
			let cut = boxedInner.search(new RegExp(lblCfg.close_pattern, "i"));
			// the box closes at a picture-led row alert too, which the published page builds after the activity box
			// (dual_language.row_callout.picture_lead.close_box_pattern; env REOROWALERTPIC_OFF)
			const plc = DataService.Data.EmitTemplates.elements?.dual_language?.row_callout?.picture_lead;
			if (plc && plc.enabled !== false && plc.close_box_pattern
				&& !(typeof process !== "undefined" && process.env && process.env[plc.env ?? "REOROWALERTPIC_OFF"])) {
				const ac = boxedInner.search(new RegExp(plc.close_box_pattern, "i"));
				if (ac > 0 && (cut <= 0 || ac < cut)) cut = ac;
			}
			if (cut > 0) { boxTail = boxedInner.slice(cut); boxedInner = boxedInner.slice(0, cut); }
		}
		// the box's class: the widget box, the dropbox box, or both when the section holds both
		const boxCls = labelled ? (lblCfg.box_class ?? "activity") : proseBox ? (bes.box_class ?? "activity")
			: hasDbx ? (hasWidget ? `activity interactive ${dbxCfg.box.cls.replace(/^activity\s+/, "")}` : dbxCfg.box.cls) : "activity interactive";
		// the side column of the section's side alerts, the right sibling of its main column (the `side alert` callout's own
		// box and column classes)
		const sDef = DataService.Data.EmitTemplates.callouts?.by_tag?.["side alert"] ?? {};
		const side = sideBoxes.length
			? `\n<div class="${sDef.side_column ?? "col-md-4 offset-md-0 col-12"}">\n${sideBoxes.map((b) => `${sDef.open ?? "<div class=\"alertActivity\">"}\n${b}\n${sDef.close ?? "</div>"}`).join("\n")}\n</div>`
			: "";
		if (inner.length) body = boxed
			? `<div class="row">\n<div class="col-md-8 col-12">\n<div class="${boxCls}"${number ? ` number="${number}"` : ""}>\n<div class="row">\n<div class="col-12">\n${boxedInner}\n</div>\n</div>\n</div>\n</div>${side}\n</div>${boxTail ? `\n<div class="row">\n<div class="col-md-8 col-12">\n${boxTail}\n</div>\n</div>` : ""}`
			: `<div class="row">\n<div class="col-md-8 col-12">\n${innerHtml}\n</div>${side}\n</div>`;
		else if (side) body = `<div class="row">${side}\n</div>`;
		// A [H2] Lesson N opener prepends its bare-col <h2> title BEFORE the box (or
		// bare body) that was just built.
		const html0 = titleHtml ? (body ? `${titleHtml}\n${body}` : titleHtml) : body;
		const html = journalHtml ? (html0 ? `${html0}\n${journalHtml}` : journalHtml) : html0;
		return { html, next: j };
	};

	/**
	 * KB 07B / 05B — re-levels the writer's `<h{from} reo|eng>` headings inside a
	 * bilingual SECTION BOX to the KB's activity heading level (h3), leaving every other level
	 * alone (the gold keeps the writer's `[H3]` at h3). Off (data `enabled:false`, env
	 * REOBOXH_OFF) or an excluded module prefix (the PNR dialect keeps its own gold's h2) →
	 * the HTML is returned untouched.
	 *
	 * @param {string} html - the box's gathered inner HTML
	 * @param {ConversionRun} run - the current run (its moduleCode drives the exclusion)
	 * @returns {string} the inner HTML with the box headings re-levelled
	 */
	static boxedHeadingRelevel(html, run) {
		const cfg = DataService.Data.EmitTemplates.elements?.dual_language?.section_grouping?.boxed_heading_level;
		if (!cfg || cfg.enabled === false) return html;
		const env = cfg.env || "REOBOXH_OFF";
		if (typeof process !== "undefined" && process.env && process.env[env]) return html;
		const code = String(run?.moduleCode || "").toUpperCase();
		if ((cfg.exclude_code_prefixes || []).some((p) => code.startsWith(String(p).toUpperCase()))) return html;
		const from = Number(cfg.from_level || 2), to = Number(cfg.to_level || 3);
		if (!(from >= 1 && from <= 6 && to >= 1 && to <= 6) || from === to) return html;
		// every h{from} open/close tag in the box (attributed reo/eng or plain) — open and close must move together
		const re = new RegExp("<(/?)h" + from + "( +(?:reo|eng)(?=[ >])[^>]*|)>", "g");
		return html.replace(re, (m, slash, attrs) => "<" + slash + "h" + to + attrs + ">");
	};

	/**
	 * Builds the bilingual audioImage PHONICS GRID — one of the most
	 * common bilingual widget shapes: a table laid out as a
	 * column-aligned IMAGE row directly above an AUDIO row
	 * (`[Item N] [Image] {desc}` over `[Item N] [Audio] {name}`, one
	 * column per letter/sound being taught).
	 *
	 * WHAT IT DOES: builds the human's
	 * `<div class="row"> <div class="col paddingR"> <div class="audioImage">
	 * <div id="{audio name}" class="audioImageOption">
	 * <img class="img-fluid" src="images/{desc}.jpg" alt="{desc}"> …`
	 * structure, one column per image/audio pair. Note there is
	 * deliberately NO `<audio>` element in the output — the image's `id`
	 * attribute IS the audio clip name, and the site's own front-end
	 * JavaScript uses that id to play the matching sound when the image is
	 * clicked.
	 *
	 * WHY IT'S CONSERVATIVE: only builds when it finds an unambiguous IMAGE
	 * row immediately followed by an AUDIO row with at least 2 columns —
	 * the exact image file extension and column widths are left to
	 * whatever the site's own styling does with them (not something this
	 * converter can know), but the overall STRUCTURE is safely derivable
	 * from the table shape alone. Data dual_language.audio_image; env
	 * toggle AUDIOIMG_OFF.
	 *
	 * @param {Object} block - a table block
	 * @returns {string|null} the rendered grid HTML, or null when the table isn't a clean image-over-audio grid (falls back to the generic cv2 placeholder elsewhere)
	 */
	static bilingualAudioImage(block) {
		const cfg = DataService.Data.EmitTemplates?.elements?.dual_language?.audio_image;
		if (!cfg || cfg.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env.AUDIOIMG_OFF)) return null;
		const rows = block?.rows ?? [];
		if (rows.length < 2) return null;
		const isImg = (c) => /\[\s*(?:image|photo)\s*\]/i.test(String(c ?? ""));
		const isAud = (c) => /\[\s*audio[^\]]*\]/i.test(String(c ?? ""));
		const clean = (c) => String(c ?? "")
			.replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "")
			.replace(/\[\s*item[^\]]*\]/ig, "")
			.replace(/\[\s*(?:image|photo|audio[^\]]*)\s*\]/ig, "")
			.replace(/\*/g, "").replace(/\s+/g, " ").trim();
		// the FIRST image row, then the NEXT audio row (column-aligned phonics grid)
		let imgRow = -1, audRow = -1;
		for (let r = 0; r < rows.length; r++) {
			const cells = Array.isArray(rows[r]) ? rows[r] : [];
			const imgN = cells.filter(isImg).length, audN = cells.filter(isAud).length;
			if (imgRow < 0 && imgN >= 2 && imgN >= audN) imgRow = r;
			else if (imgRow >= 0 && audRow < 0 && audN >= 2) { audRow = r; break; }
		}
		if (imgRow < 0 || audRow < 0) return null;
		const imgs = rows[imgRow], auds = rows[audRow];
		const n = Math.min(imgs.length, auds.length);
		const cols = [];
		for (let i = 0; i < n; i++) {
			if (!isImg(imgs[i]) && !isAud(auds[i])) continue;
			const desc = clean(imgs[i]), name = clean(auds[i]) || desc;
			cols.push(`<div class="col paddingR">\n<div class="audioImage">\n<div id="${Utils.EscapeHtml(name)}" class="audioImageOption">\n<img class="img-fluid" src="images/${Utils.EscapeHtml(desc)}.jpg" alt="${Utils.EscapeHtml(desc)}">\n</div>\n</div>\n</div>`);
		}
		if (cols.length < 2) return null;
		return `<div class="row">\n${cols.join("\n")}\n</div>`;
	};

	/**
	 * Builds a BILINGUAL CALLOUT CONTAINER. When a bilingual table's very
	 * first cell carries a callout tag — `[Alert]` / `[Alert Solid]`
	 * (renders as the "important" style) / `[Whakataukī]` / `[Supervisors
	 * note]` / `[Wananga]` / `[Quote]`, matched against the shared
	 * Emit_Templates.callouts catalogue used everywhere else in the
	 * converter — this builds the matching human container (`div.whakatauki`
	 * / `div.alert` / `div.alert.solid` / `row.supervisor` / …) with its
	 * rows unfolded reo/eng INSIDE it, instead of falling back to the
	 * generic cv2-interactive placeholder box. (The multi-item ACTIVITY
	 * container that wraps several tables/widgets together is a different,
	 * separate concern — see bilingualActivity below.)
	 *
	 * @param {Object} block - a table block whose first cell may open a callout
	 * @param {ConversionRun} run - the current run
	 * @param {TagNormaliser} norm - resolves the leading `[Tag]` to find out which callout it is
	 * @returns {string|null} the rendered container HTML, or null when the first cell doesn't lead with a recognised callout tag
	 */
	static bilingualContainer(block, run, norm) {
		const cfg = DataService.Data.EmitTemplates.elements?.dual_language;
		if (!cfg || cfg.enabled === false) return null;
		const rows = block.rows ?? [];
		if (!rows.length || !Array.isArray(rows[0])) return null;
		const callouts = DataService.Data.EmitTemplates.callouts || {};
		let canon = null, def = null;
		for (const c of [rows[0][0], rows[0][1]]) {
			const m = String(c ?? "").match(/^\s*\[([^\]]+)\]/);
			if (!m) continue;
			let t = null; try { t = norm.Parse(`[${m[1]}]`)?.primary?.tag ?? null; } catch { t = null; }
			if (t && callouts[t] && t !== "side alert") { canon = t; def = callouts[t]; break; }
		}
		if (!def || !def.open) return null;
		const out = [];
		for (let r = 0; r < rows.length; r++) {
			const R = this.bilingualSplit(rows[r][1], run, norm, block?.wtPage, block?.links), E = this.bilingualSplit(rows[r][0], run, norm, block?.wtPage, block?.links);
			for (const p of R.text) out.push(this.langAttr(p, "reo"));
			for (const p of E.text) out.push(this.langAttr(p, "eng"));
			for (const m of (R.media.length ? R.media : E.media)) out.push(m);
		}
		if (!out.length) return null;
		const open = Utils.FillTemplate(def.open, { modifiers: "" }), inner = out.join("\n"), close = def.close;
		if (def.own_row) return `${open}\n${inner}\n${close}`;                                   // supervisor
		if (canon === "whakatauki" || canon === "quote" || canon === "wananga")                  // bare box, col-md-12
			return `<div class="row">\n<div class="col-md-12 col-12">\n${open}\n${inner}\n${close}\n</div>\n</div>`;
		return `<div class="row">\n<div class="col-md-8 col-12">\n${open}\n<div class="row">\n<div class="col-12">\n${inner}\n</div>\n</div>\n${close}\n</div>\n</div>`;  // alert / important
	};

	// --- Bilingual ACTIVITY grouping helpers ---
	// Matches the standalone "[Activity: Embedded]" / "[Activity Embedded]" marker some
	// writers use to flag a table as the start of a bilingual activity.
	static activityMarkerRe = /^\s*\[\s*activity[:\s]*embedded\s*\]/i;
	// Matches a standalone "Activity NA:" / "Ngohe NA:" label (e.g. "Activity 1A:") on a
	// line of its own — the same shape actLabelRe (above) matches, kept separate here
	// because this one is also used to extract the captured number, not just detect it.
	static activityNumRe = /^\s*(?:activity|ngohe)\s+([0-9]+[A-Za-z]?)\s*:?\s*$/i;

	/**
	 * Is this table's header row an "English | Māori" bilingual content
	 * table header?
	 *
	 * @param {Object} block - a table block
	 * @returns {boolean} true when row 0 folds to English in column 1 and Māori in column 2
	 */
	static bilingualHeader(block) {
		const cfg = DataService.Data.EmitTemplates.elements?.dual_language;
		const rows = block?.rows ?? [];
		if (!rows.length || !Array.isArray(rows[0]) || rows[0].length < 2) return false;
		const fold = (s) => Utils.Fold(String(s ?? "")).trim();
		return new RegExp(cfg?.header_english || "english", "i").test(fold(rows[0][0]))
			&& new RegExp(cfg?.header_maori || "māori|maori|te reo", "i").test(fold(rows[0][1]));
	};

	/**
	 * Does this table carry an `[Activity Embedded]` marker, or an
	 * "Activity NA:" / "Ngohe NA:" row, anywhere in it?
	 *
	 * @param {Object} block - a table block
	 * @returns {boolean} true when any cell matches either pattern
	 */
	/**
	 * The header-less paired table's form test (dual_language.headerless_paired_rows): every row (up to max_rows) has
	 * exactly two cells, both opening with the same lead tag the form lists, the cells different, each with words after
	 * its tag and neither carrying a widget invocation. Returns { swap } — swap when the FIRST column scores as the
	 * Māori cell (reo_marker_pattern counted per cell, detect_orientation) — or null when the table is not the form.
	 *
	 * @param {Object} block - a table block
	 * @param {Object} cfg - the dual_language data block
	 * @returns {{swap: boolean}|null}
	 */
	static #headerlessPairedRows(block, cfg) {
		const f = cfg?.headerless_paired_rows;
		if (!f || f.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[f.env ?? "REOPAIRROWS_OFF"])) return null;
		const rows = block?.rows ?? [];
		if (!rows.length || rows.length > (f.max_rows ?? 1) || this.bilingualHeader(block)) return null;
		const leadRe = new RegExp(f.lead_pattern ?? "^\\s*\\[\\s*(body|h[1-6])\\s*\\]", "i");
		const widgetRe = new RegExp(this.embeddedWidgetRe.source, "i");
		const reoRe = f.reo_marker_pattern ? new RegExp(f.reo_marker_pattern, "giu") : null;
		const strip = (c) => String(c ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\*+/g, "").trim();
		let scoreA = 0, scoreB = 0;
		for (const r of rows) {
			if (!Array.isArray(r) || r.length !== 2) return null;
			const a = strip(r[0]), b = strip(r[1]);
			const ma = leadRe.exec(a), mb = leadRe.exec(b);
			if (!ma || !mb || String(ma[1] ?? "").toLowerCase() !== String(mb[1] ?? "").toLowerCase()) return null;
			if (!a.slice(ma[0].length).trim() || !b.slice(mb[0].length).trim() || a.toLowerCase() === b.toLowerCase()) return null;
			if (widgetRe.test(a) || widgetRe.test(b)) return null;
			if (reoRe) { scoreA += (a.match(reoRe) || []).length; scoreB += (b.match(reoRe) || []).length; }
		}
		return { swap: f.detect_orientation !== false && scoreA > scoreB };
	}

	static isActivityMarker(block) {
		for (const row of (block?.rows ?? [])) for (const c of row) {
			const s = String(c ?? "");
			if (this.activityMarkerRe.test(s) || this.activityNumRe.test(s.trim())) return true;
			if (this.#redMarkerOn() && this.activityMarkerRe.test(this.#stripRed(s))) return true;
		}
		return false;
	};

	// THE RED-WRAPPED [Activity: Embedded] MARKER. The MTK writer types the marker in the
	// template's red style, so the raw cell reads
	// "🔴[RED TEXT] [Activity: Embedded] Word select [/RED TEXT]🔴" and the start-anchored
	// activityMarkerRe does not match it: the gather below (KB 07B "Activity Structure") would not
	// fire and the instruction table + its data tables would ship as top-level bilingual-unbuilt
	// dumps (TRR modules). The red-run markers are stripped before the test, and the marker
	// row itself ships as the writer's own note (a cv2-note) — never as a stray
	// "Word select" paragraph. Data: dual_language.activity_marker_red. Env toggle: ACTMARKRED_OFF.
	/** True when the table is an activity marker ONLY through a red-wrapped
	 *  [Activity: Embedded] cell (the plain start-anchored test declines it): the caller wraps and numbers
	 *  exactly these boxes, leaving every pre-existing activity path untouched. */
	static isRedOnlyActivityMarker(block) {
		if (!this.#redMarkerOn()) return false;
		let red = false;
		for (const row of (block?.rows ?? [])) for (const c of row) {
			const s = String(c ?? "");
			if (this.activityMarkerRe.test(s) || this.activityNumRe.test(s.trim())) return false;
			if (this.activityMarkerRe.test(this.#stripRed(s))) red = true;
		}
		return red;
	};
	static #redMarkerOn() {
		const c = DataService.Data.EmitTemplates.elements?.dual_language?.activity_marker_red;
		return !!c && c.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[c.env ?? "ACTMARKRED_OFF"]);
	};
	static #stripRed(s) {
		return String(s ?? "").replace(/\u{1f534}/gu, "").replace(/\[\/?RED TEXT\]/g, "").trim();
	};

	/**
	 * THE VIDEO WITH NO ADDRESS NAMES ITSELF. A bilingual cell's «[Item N] [Video] <title>» part carries no address (the
	 * Media List row it names, when there is one, holds a SharePoint or mail-safety link at most), so its frame ships
	 * empty. The body path's missing-source flag (MediaBuilder.NoUrlFlag) is the developer's record of which video goes
	 * there; this is the same flag for the cell, naming the writer's whole line — the item number and the title.
	 * A part that carries an address is never flagged. Data dual_language.video_no_source; env REOVIDEONOURL_OFF.
	 * @returns {string} the red flag's HTML, or "" when the rule is off
	 */
	/**
	 * THE NUMBERED VIDEO PART TAKES ITS MEDIA LIST ROW. A bilingual cell's «[Item N] [Video] <title>» part never carries
	 * an address; its Media List row does. The row is read by MediaBuilder.MediaListRowUrl (the writer's number, else the
	 * title's words and the table's own page), and a video host's address builds the body path's embed — the YouTube
	 * frame, the group's host and icon conventions, the row's crop; an address the page cannot embed keeps the empty
	 * frame under the developer's flag naming the line and the address. Null when no row decides, so the empty frame
	 * and its flag stand as before. Data dual_language.video_media_list_row; env REOVIDEOMLROW_OFF.
	 * @param {string} part - the cell part
	 * @param {ConversionRun} run - the run
	 * @param {TagNormaliser} norm - the run's normaliser
	 * @param {number|null} wtPage - the table's Writers Template page, when known
	 * @returns {string|null} the embed's HTML, or null
	 */
	static #videoRowEmbed(part, run, norm, wtPage) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.video_media_list_row;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOVIDEOMLROW_OFF"])) return null;
		const it = { type: "tag", text: this.#stripRed(part).replace(/\s+/g, " ").trim(), blackAfter: "",
			block: { links: [], wtPage: Number.isInteger(wtPage) ? wtPage : undefined } };
		const url = MediaBuilder.MediaListRowUrl(it, "video", run);
		if (!url) return null;
		// an address the page cannot embed (SharePoint): the empty frame under the flag that names the line and the address
		if (!MediaBuilder.MediaListRowEmbeddable(url)) {
			return `${MediaBuilder.MediaListRowFlag(it, run, url, it.text)}\n<div class="videoSection ratio ratio-16x9">\n<iframe></iframe>\n</div>`;
		}
		it._mediaUrl = url;
		const frags = MediaBuilder.media(it, [it], 0, "video", run, norm);
		return frags.length ? frags.join("\n") : null;
	};

	/**
	 * A RED NOTE INSIDE A BILINGUAL CELL IS THE WRITER'S NOTE. A cell part that is entirely red with no bracket tag and at
	 * least min_words words («Note to CS - Please use Sassoon font.») is the writer's instruction to Creative Services: the
	 * retained Writers Note (NotesAndComments.redFlag, kind cs — its template-placeholder guard included), never learner
	 * text. Returns null when the rule does not apply (a tag, a short label, the rule off); "" when the note is omitted.
	 * Data dual_language.red_prose_note; env REOREDNOTE_OFF.
	 * @param {string} part - the cell part
	 * @param {ConversionRun} run - the run
	 * @returns {string|null} the note's HTML, "" or null
	 */
	/** The cell's «/»-separated parts with the writer's red markers kept (the split TablesAndGrids.cellParts makes, before
	 *  it strips the markers), so a wholly-red part can be told from learner text. */
	static #rawCellParts(cell) {
		const cp = DataService.Data.EmitTemplates?.elements?.soft_break_lead?.cell_parts;
		const run = !!cp && cp.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[cp.env || "CELLSLASH_OFF"]);
		return String(cell ?? "").split(run ? /\s+\/(?:\s+\/)*\s+/ : /\s+\/\s+/).map((p) => p.trim()).filter(Boolean);
	};

	static #redProseNote(part, run) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.red_prose_note;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOREDNOTE_OFF"])) return null;
		const m = String(part ?? "").trim().match(/^\u{1f534}\[RED TEXT\]\s*([\s\S]*?)\s*\[\/RED TEXT\]\u{1f534}$/u);
		if (!m || /[[\]]/.test(m[1])) return null;
		const words = m[1].replace(/[*_]/g, "").trim().split(/\s+/).filter(Boolean);
		if (words.length < (c.min_words ?? 3)) return null;
		return NotesAndComments.redFlag(m[1].replace(/\s+/g, " ").trim(), run, "cs") || "";
	};

	/** The mixed form of the rule above: a part that opens with a red label and goes on in black lifts the label to the
 *  retained Writers Note and keeps the black remainder as the part (dual_language.red_prose_note.mixed_lead; env
 *  REOREDLEAD_OFF). Returns {note, rest} or null. */
	static #redLeadNote(rawPart, run) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.red_prose_note;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOREDNOTE_OFF"])) return null;
		const ml = TablesAndGrids.redLeadNote(rawPart, c.mixed_lead);
		if (!ml) return null;
		return { note: NotesAndComments.redFlag(ml.note, run, "cs") || "", rest: ml.rest };
	};

	/**
	 * THE VIDEO PART'S OWN HYPERLINK IS ITS ADDRESS. A bilingual cell's «[Item N] [Video] <title>» part whose title words
	 * carry the writer's hyperlink (a table block keeps its links apart from the cell text) had no address in its text and
	 * shipped the missing-source flag — «… with no URL found» — though the address sat on the words. The block's link
	 * whose words stand inside the part gives the address: a login-wall host (SharePoint) keeps the empty frame under the
	 * flag that names the line and the address (MediaBuilder.LoginWallFrame); any other video host builds the body path's
	 * embed. Null when no link decides. Data dual_language.video_part_link; env REOVIDEOLINK_OFF.
	 * @param {string} part - the cell part
	 * @param {Array<{text:string,target:string}>|null} links - the table block's hyperlinks
	 * @param {ConversionRun} run - the run
	 * @param {TagNormaliser} norm - the run's normaliser
	 * @returns {string|null} the frame's HTML, or null
	 */
	static #videoPartLink(part, links, run, norm) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.video_part_link;
		if (!c || c.enabled === false || !Array.isArray(links) || !links.length
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOVIDEOLINK_OFF"])) return null;
		const norm1 = (x) => String(x ?? "").replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
		const label = norm1(this.#stripRed(part));
		const words = norm1(label.replace(/\[[^\]]*\]/g, " "));
		if (!words) return null;
		const hit = links.find((l) => {
			const t = norm1(l?.text);
			return t.length >= (c.min_text_chars ?? 3) && /^https?:\/\//i.test(String(l?.target ?? "").trim()) && words.includes(t);
		});
		if (!hit) return null;
		const url = String(hit.target).trim();
		const wall = MediaBuilder.LoginWallFrame(url, label, run);
		if (wall) return wall;
		const it = { type: "tag", text: label, blackAfter: "", block: { links: [] }, _mediaUrl: url };
		const frags = MediaBuilder.media(it, [it], 0, "video", run, norm);
		return frags.length ? frags.join("\n") : null;
	};

	static #videoNoSourceFlag(part, run) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.video_no_source;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOVIDEONOURL_OFF"])) return "";
		const label = this.#stripRed(part).replace(/\s+/g, " ").trim();
		if (!label || /https?:\/\/|www\./i.test(label)) return "";
		return NotesAndComments.redFlag(Utils.FillTemplate(c.flag ?? "{label} with no URL found — add the video source.", { label }), run);
	};

	/** THE «[Button] [Go to PDF]» PART AND THE DOCUMENT PART AFTER IT ARE ONE BUTTON (data dual_language.pdf_button; env
	 *  REOPDFBUTTON_OFF): the compiled rule, or null when it is off. */
	static #pdfButtonCfg() {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.pdf_button;
		if (!c || c.enabled === false || !c.part_pattern || !c.item_pattern
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOPDFBUTTON_OFF"])) return null;
		return {
			re: new RegExp(c.part_pattern, "i"),
			item: new RegExp(c.item_pattern, "i"),
			strip: c.label_strip_pattern ? new RegExp(c.label_strip_pattern, "gi") : null,
			html: c.button_html || "<a href=\"{href}\" target=\"_blank\"><div class=\"button\">{label}</div></a>",
			todo: c.todo_note || "",
			inPlace: c.in_place !== false,
			// the Kiwi learning guide's button is KB 07C §16's reo / eng pair (pdf_button.kiwi; env REOKIWIBTN_OFF)
			kiwi: (() => {
				const k = c.kiwi;
				if (!k || k.enabled === false || !k.label_pattern || !k.label_reo || !k.label_eng
					|| (typeof process !== "undefined" && process.env && process.env[k.env ?? "REOKIWIBTN_OFF"])) return null;
				return { re: new RegExp(k.label_pattern, "iu"), reo: k.label_reo, eng: k.label_eng,
					html: k.button_html || "<a {lang}href=\"{href}\" target=\"_blank\"><div class=\"button\">{label}</div></a>" };
			})(),
		};
	};

	/** The document's button for a «[Button] [Go to PDF]» part whose NEXT part names the document, or null (the part is not
	 *  the request, or no document part follows). The label is the writer's document title — the Kiwi learning guide's is KB 07C
	 *  §16's reo / eng pair instead (pdf_button.kiwi); the writer's own link on those
	 *  words is the To Do's address (a staff folder, never the learner's href), the href left blank as the dropbox's is. */
	static #pdfButton(part, next, c, links, run) {
		if (!c.re.test(String(part ?? "")) || !next) return null;
		const im = String(next).match(c.item);
		if (!im) return null;
		let label = String(im[1] ?? "");
		if (c.strip) label = label.replace(c.strip, " ");
		label = label.replace(/\s+/g, " ").trim();
		if (!label) return null;
		const lk = (links ?? []).find((l) => l && String(l.text ?? "").replace(/\s+/g, " ").trim() && label.includes(String(l.text).replace(/\s+/g, " ").trim()));
		const kw = c.kiwi && c.kiwi.re.test(label) ? c.kiwi : null;
		const out = kw
			? [Utils.FillTemplate(kw.html, { lang: "reo ", href: "", label: Utils.EscapeHtml(kw.reo) }),
				Utils.FillTemplate(kw.html, { lang: "eng ", href: "", label: Utils.EscapeHtml(kw.eng) })]
			: [Utils.FillTemplate(c.html, { href: "", label: Utils.EscapeHtml(label) })];
		if (c.todo) {
			const note = NotesAndComments.redFlag(Utils.FillTemplate(c.todo, { label, link: lk?.target ? ` (the writer's link: ${lk.target})` : "" }), run, "todo");
			if (note) out.push(note);
		}
		return out.join("\n");
	};

	/** THE DROPBOX REQUEST IN A BILINGUAL CELL IS THE UPLOAD BUTTON (data dual_language.dropbox_button; env REODROPBOX_OFF):
	 *  the compiled rule — the part pattern, the two labels, the reo / eng pair (`pair`, KB 07B §11; env REODBXPAIR_OFF
	 *  keeps the single English anchor), the anchor template, the To Do and the section-box half (box_section; env
	 *  REODBXBOX_OFF) — or null when the rule is off. */
	static #dropboxCfg() {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.dropbox_button;
		if (!c || c.enabled === false || !c.part_pattern
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REODROPBOX_OFF"])) return null;
		const bs = c.box_section;
		const box = bs && bs.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[bs.env ?? "REODBXBOX_OFF"])
			? { cls: bs.class || "activity dropbox", mode: bs.mode === "section" ? "section" : "button" } : null;
		return {
			re: new RegExp(c.part_pattern, "i"),
			labelEng: c.label_eng || "Upload to dropbox",
			labelReo: c.label_reo || "",
			pair: c.pair !== false && !!c.label_reo
				&& !(typeof process !== "undefined" && process.env && process.env[c.pair_env ?? "REODBXPAIR_OFF"]),
			html: c.button_html || "<a {lang}href=\"\" target=\"_blank\"><div class=\"button\">{label}</div></a>",
			todo: c.todo_note || "",
			box,
		};
	};

	/** The upload button for one dropbox request part: the reo anchor (when paired), the eng anchor, then the To Do that
	 *  names the writer's own words — the href is blank, the per-module rcode being in no Writers Template. */
	static #dropboxButton(part, c, run) {
		const out = [];
		if (c.pair) out.push(Utils.FillTemplate(c.html, { lang: "reo ", label: Utils.EscapeHtml(c.labelReo) }));
		out.push(Utils.FillTemplate(c.html, { lang: c.pair ? "eng " : "", label: Utils.EscapeHtml(c.labelEng) }));
		if (c.todo) {
			const spec = this.#stripRed(part).replace(/\s+/g, " ").trim();
			const note = NotesAndComments.redFlag(Utils.FillTemplate(c.todo, { spec: spec || "(bare [dropbox] marker)" }), run);
			if (note) out.push(note);
		}
		// the «button» box mode: the button and its To Do sit in their own activity dropbox box (the Standard path's
		// free-dropbox form), leaving the section's other elements where they were
		if (c.box && c.box.mode === "button")
			return `<div class="${c.box.cls}">\n<div class="row">\n<div class="col-12">\n${out.join("\n")}\n</div>\n</div>\n</div>`;
		return out.join("\n");
	};

	/** True when a rendered fragment holds the upload button this rule builds (its eng label inside div.button). */
	static #isDropbox(html, c) {
		return !!c && typeof html === "string" && html.includes(`<div class="button">${Utils.EscapeHtml(c.labelEng)}</div>`);
	};

	/** Media are emitted from ONE cell of a bilingual row, and the dropbox request sits in the English cell alone — so the
	 *  chosen cell's split adopts the other cell's button (once, after its own text) rather than losing it. */
	static #adoptOtherDropbox(chosen, other, c) {
		if (!c || !chosen || !other || !Array.isArray(other.media) || !Array.isArray(chosen.media)) return;
		for (const m of other.media) {
			if (!this.#isDropbox(m, c) || chosen.media.includes(m)) continue;
			chosen.media.push(m);
			if (Array.isArray(chosen.mediaPos)) chosen.mediaPos.push(chosen.text.length);
		}
	};

	/**
	 * Does this table's first cell lead with a recognised callout tag?
	 * Used by bilingualSection (above) to know when a table should STOP a
	 * section gather and get its own callout box instead of being folded
	 * into the section.
	 *
	 * @param {Object} block - a table block
	 * @param {TagNormaliser} norm - resolves the leading `[Tag]` to a canonical tag
	 * @returns {boolean} true when the first cell opens with a callout tag (other than "side alert", which is handled elsewhere)
	 */
	/**
	 * A lesson's closing heading («Finished!», «What have I learned?» and their te reo) pinned at the level it was built at, the
	 * writer's own (dual_language.closing_heading_pin; env NESTEDTBL_OFF): the heading leveller keeps a pinned heading at its level
	 * and strips the mark.
	 *
	 * @param {string} html - one built cell heading
	 * @returns {string} the same HTML, its closing headings marked
	 */
	static pinClosingHeadings(html) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.closing_heading_pin;
		if (!html || !c || c.enabled === false || !c.pattern) return html;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "NESTEDTBL_OFF"]) return html;
		const re = new RegExp(c.pattern, "i");
		return String(html).replace(/<h([1-6])((?:\s[^>]*)?)>([\s\S]*?)<\/h\1>/g, (all, d, attrs, inner) =>
			(/data-wdb?=/.test(attrs) || !(c.digits ?? [3]).includes(Number(d)) || !re.test(inner.replace(/<[^>]*>/g, ""))) ? all : `<h${d} data-wd="${d}"${attrs}>${inner}</h${d}>`);
	};

	static nestedTablesOn() {
		const c = DataService.Data.InputDocRules?.nested_tables;
		if (!c || c.enabled === false) return false;
		return !(typeof process !== "undefined" && process.env && process.env[c.env ?? "NESTEDTBL_OFF"]);
	};

	/**
	 * The lesson table's rows after a table the writer typed in a cell, when they open with an alert row (both cells lead with the
	 * same callout tag, red marks and all): the lesson's closing part — the alert, «Finished!», «What have I learned?» — which the
	 * published page builds after the activity box, as it does when the writer's table did not hold a table
	 * (Input_Doc_Rules.nested_tables; env NESTEDTBL_OFF).
	 */
	static #closingContinuation(block, norm) {
		if (!block?.continuesTable || !this.nestedTablesOn() || !norm) return false;
		const callouts = DataService.Data.EmitTemplates.callouts || {};
		const tagOf = (x) => {
			const m = String(x ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]|\*/gu, "").trim().match(/^\[([^\]]+)\]/);
			if (!m) return null;
			try { return norm.Parse(`[${m[1]}]`)?.primary?.tag ?? null; } catch { return null; }
		};
		const row = block.rows?.[0] ?? [];
		const t = tagOf(row[0]);
		return !!t && t === tagOf(row[1]) && !!(callouts[t] || callouts.by_tag?.[t]) && t !== "side alert";
	};

	/** The row of a table's learning-journal heading (its first row, or the one after the header row), or -1
	 *  (section_grouping.journal_note_after_box; env JOURNALNOTEOUT_OFF). */
	static journalNoteTable(block) {
		const c = DataService.Data.EmitTemplates.elements?.dual_language?.section_grouping?.journal_note_after_box;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "JOURNALNOTEOUT_OFF"])) return -1;
		const re = new RegExp(c.heading_pattern ?? "^learning\\s*journal:?$", "i");
		const bare = (x) => String(x ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]|\[[^\]]*\]|\*/gu, "").replace(/\s+/g, " ").trim();
		const at = this.bilingualHeader(block) ? 1 : 0;   // the writer's «English ║ Te Reo Māori» header row comes first
		const row = block?.rows?.[at] ?? [];
		return row.length > 0 && row.length <= 3 && /^\s*(?:\u{1f534})?\s*\[RED TEXT\]\s*\[H\d\]/iu.test(String(row[0] ?? "").replace(/\*/g, "")) && re.test(bare(row[0])) ? at : -1;
	};

	/** The first row after «from» that opens the next lesson (a «[H2] Lesson N» row), or -1. */
	static #nextLessonRow(block, from) {
		const lcfg = DataService.Data.EmitTemplates.elements?.dual_language?.section_grouping?.lesson_heading;
		const re = new RegExp(lcfg?.pattern || "\\[\\s*h2\\s*\\]\\s*(?:lesson|hei\\s*mahi|ngohe)\\s+(\\d+)", "i");
		const strip = (s) => String(s ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\*/g, "");
		const rows = block?.rows ?? [];
		for (let r = from + 1; r < rows.length; r++) if ((rows[r] ?? []).some((c) => re.test(strip(c)))) return r;
		return -1;
	};

	static isCalloutTable(block, norm) {
		const callouts = DataService.Data.EmitTemplates.callouts || {};
		for (const c of [block?.rows?.[0]?.[0], block?.rows?.[0]?.[1]]) {
			const m = String(c ?? "").match(/^\s*\[([^\]]+)\]/);
			if (!m) continue;
			let t = null; try { t = norm.Parse(`[${m[1]}]`)?.primary?.tag ?? null; } catch { t = null; }
			if (t && callouts[t] && t !== "side alert") return true;
		}
		return false;
	};

	/**
	 * Builds a BILINGUAL ACTIVITY container from a set of blocks the
	 * caller has already gathered together — the `[Activity Embedded]`
	 * marker table plus whatever widget-spec / content tables followed it.
	 *
	 * WHAT IT DOES: produces
	 * `<div class="activity interactive" number="NA"><div class="row">
	 * <div class="col-12"> … </div></div></div>`, where the inner content
	 * comes from each gathered block in turn: an English|Māori bilingual
	 * table or the marker table itself gets unfolded reo/eng (with its
	 * marker/number/header rows stripped out first, since those are
	 * structural, not content); a widget-spec table (data for an
	 * interactive widget the converter doesn't build yet) becomes a
	 * cv2-interactive placeholder instead. The activity's number=
	 * attribute is read from whichever block carries an "Activity NA:"
	 * row.
	 *
	 * @param {Object[]} blocks - the gathered blocks that make up this activity
	 * @param {ConversionRun} run - the current run
	 * @param {TagNormaliser} norm - resolves `[Tag]` markers found in cells
	 * @returns {string|null} the rendered activity container HTML, or null when there's nothing to render
	 */
	static bilingualActivity(blocks, run, norm, alb = null) {
		const cfg = DataService.Data.EmitTemplates.elements?.dual_language;
		if (!cfg || cfg.enabled === false || !blocks || !blocks.length) return null;
		const mRe = this.activityMarkerRe, nRe = this.activityNumRe;
		let number = "";
		const out = [];
		// alb = the act_label_box config (a TRR family dialect): the label row is read through the writer's bold / red
		// markers and dropped (the caller numbers the box, KB 07B decimal); a marker table's DATA rows become one hand-off
		const albLabel = (c) => !!alb && alb.labelRe.test(this.#albClean(c));
		for (const block of blocks) {
			const rows = block?.rows ?? [];
			if (!alb) for (const row of rows) for (const c of row) { const nm = String(c ?? "").match(nRe); if (nm && !number) number = nm[1]; }
			const dataFrom = (alb && alb.dataHandoff && this.isActivityMarker(block) && !this.bilingualHeader(block)) ? this.#markerDataFrom(rows) : -1;
			// The bilingual INTRO table unfolds inside the box exactly as it does free (bilingualRows — the header row
			// skipped, reo / eng interleaved per element, the `Activity NX:` label line stripped)
			if (alb && this.bilingualHeader(block)) {
				const lv = alb.introH2Level;   // KB 07B: the box's title is an h3
				for (const h of this.bilingualRows(block, run, undefined, norm))
					out.push(lv ? String(h).replace(/^(\s*<)h2\b/i, `$1h${lv}`).replace(/<\/h2>(\s*)$/i, `</h${lv}>$1`) : h);
				continue;
			}
			if (this.bilingualHeader(block) || this.isActivityMarker(block)) {
				for (let ri = 0; ri < rows.length; ri++) {
					const row = rows[ri];
					if (dataFrom >= 0 && ri >= dataFrom) {
						const dataBlock = { ...block, rows: rows.slice(dataFrom) };
						const rowQuiz = this.#rowQuiz(dataBlock, run, norm, this.#askText({ rows: rows.slice(0, dataFrom) }));
						if (rowQuiz) { out.push(rowQuiz); break; }
						const own = this.EmbeddedLoose(dataBlock, rows.slice(0, dataFrom).flat().join(" "), run, norm);
						if (own) { out.push(own); break; }
						out.push(this.UnbuiltBox(TablesAndGrids.contentTable(dataBlock, run, true, norm), dataBlock, run,
							"the data rows of a bilingual activity marker table — kept raw"));
						break;
					}
					const c0 = String(row[0] ?? ""), c1 = String(row[1] ?? "");
					if (albLabel(c0) && albLabel(c1)) continue;
					if (nRe.test(c0.trim()) || /^english$/i.test(Utils.Fold(c0).trim())) continue;
					// A red-wrapped marker row is the writer's widget request: their note, not a paragraph
					if (this.#redMarkerOn() && !mRe.test(c0) && mRe.test(this.#stripRed(c0))) {
						out.push(NotesAndComments.redFlag(this.#stripRed(c0), run, "cs"));
						continue;
					}
					const R = this.bilingualSplit(c1.replace(mRe, "").replace(/^\s*\[[^\]]*\]\s*$/, ""), run, norm);
					const E = this.bilingualSplit(c0.replace(mRe, "").replace(/^\s*\[[^\]]*\]\s*$/, ""), run, norm);
					for (const p of R.text) out.push(this.langAttr(p, "reo"));
					for (const p of E.text) out.push(this.langAttr(p, "eng"));
					for (const m of (R.media.length ? R.media : E.media)) out.push(m);
				}
			} else {
				const rowQuiz = this.#rowQuiz(block, run, norm, this.#askText(blocks[blocks.indexOf(block) - 1]));
				if (rowQuiz) { out.push(rowQuiz); continue; }
				const own = this.EmbeddedLoose(block, (blocks[blocks.indexOf(block) - 1]?.rows ?? []).flat().join(" "), run, norm);
				if (own) { out.push(own); continue; }
				out.push(this.UnbuiltBox(TablesAndGrids.contentTable(block, run, true, norm), block, run,
					"a widget-spec or data table inside a bilingual activity box — kept raw"));
			}
		}
		if (!out.length) return null;
		const num = number ? ` number="${number}"` : "";
		// An intro-only label box (no widget table followed) is a plain activity
		const cls = (alb && blocks.length === 1 && !out.some((h) => /cv2-interactive/.test(h))) ? "activity" : "activity interactive";
		return `<div class="${cls}"${num}>\n<div class="row">\n<div class="col-12">\n${out.join("\n")}\n</div>\n</div>\n</div>`;
	};

	/**
	 * KB 07B "Activity Structure", a §1d FAMILY dialect. The data block
	 * dual_language.act_label_box with its label pattern compiled, or null when it is off (data flag / env ACTLABELBOX_OFF) or the
	 * module is outside its code_prefixes.
	 * @param {ConversionRun} run - the current run (reads run.moduleCode)
	 * @returns {{labelRe: RegExp, dataHandoff: boolean}|null}
	 */
	static actLabelBoxCfg(run) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.act_label_box;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "ACTLABELBOX_OFF"])) return null;
		const code = String(run?.moduleCode ?? "").toUpperCase();
		if (!(c.code_prefixes ?? []).some((p) => code.startsWith(String(p).toUpperCase()))) return null;
		if ((c.exclude_codes ?? []).some((x) => code === String(x).toUpperCase())) return null;
		return {
			labelRe: new RegExp(c.label_pattern ?? "^(?:activity|ngohe)\\s*\\d+(?:\\.\\d+)?\\s*[a-z]?\\s*:?$", "i"),
			// The data-row hand-off has its own env (ACTDATA_OFF turns off the data-row hand-off alone)
			dataHandoff: c.data_rows_handoff !== false
				&& !(typeof process !== "undefined" && process.env && process.env[c.data_env ?? "ACTDATA_OFF"]),
			introH2Level: c.intro_h2_level ?? null,
		};
	};

	/** A cell with the writer's red markers, [tags] and bold stripped, whitespace collapsed. */
	static #albClean(c) {
		return String(c ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\[[^\]]*\]/g, "").replace(/\*/g, "")
			.replace(/\s+/g, " ").trim();
	};

	/**
	 * Is this the bilingual INTRO of an activity: an English|Māori header row, then a first content row whose two cells
	 * are the `Activity NX:` / `Ngohe NX:` label pair (read through bold / red markers)?
	 * @param {Object} block - a table block
	 * @param {Object} alb - actLabelBoxCfg()
	 * @returns {boolean}
	 */
	static isActLabelTable(block, alb) {
		if (!alb || !this.bilingualHeader(block)) return false;
		const row = (block?.rows ?? [])[1];
		if (!Array.isArray(row) || row.length < 2) return false;
		return alb.labelRe.test(this.#albClean(row[0])) && alb.labelRe.test(this.#albClean(row[1]));
	};

	/**
	 * The index of the first DATA row of an `[Activity: Embedded]` marker table: the rows before it are the marker line,
	 * the `[H#]` instruction headings, the `[Body]` instructions and blank rows; everything from the first other row on is the widget's
	 * data (word lists, answer grids, the nested sentence | word | picture | audio table). -1 when the table has no data rows.
	 * @param {string[][]} rows
	 * @returns {number}
	 */
	static #markerDataFrom(rows) {
		for (let r = 0; r < rows.length; r++) {
			const cells = (rows[r] || []).map((c) => String(c ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").trim());
			if (!cells.some(Boolean)) continue;
			const first = cells.find(Boolean);
			if (this.activityMarkerRe.test(first) || /^\[\s*(?:h[1-6]|body)\s*\]/i.test(first)) continue;
			return r;
		}
		return -1;
	};

	/**
	 * TICK-BOX LINES IN TWO LANGUAGES ARE ONE LIST PER LANGUAGE (a whole-page pass). A run of paragraphs the writer opened with
	 * a tick box, tagged `reo` and `eng` by the row pairing, becomes the two lists the published pages build: the te reo list,
	 * then the English list, each item without its box mark. A run needs two or more items in each language.
	 * Data flag: elements.dual_language.tick_pair_lists   Env toggle: TICKPAIRLIST_OFF
	 *
	 * @param {string} html - the assembled page
	 * @returns {string} the page with each such run built as a `<ul reo>` and a `<ul eng>`
	 */
	static TickPairLists(html) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.tick_pair_lists;
		if (!c || c.enabled === false || typeof html !== "string" || html.indexOf(" reo>") < 0
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "TICKPAIRLIST_OFF"])) return html;
		const marks = c.marks ?? "☐", min = c.min_items ?? 2;
		const one = new RegExp(`<p (reo|eng)>\\s*[${marks}]\\s*((?:(?!</p>)[\\s\\S])*)</p>`, "g");
		const run = new RegExp(`(?:<p (?:reo|eng)>\\s*[${marks}](?:(?!</p>)[\\s\\S])*</p>\\s*){${min * 2},}`, "g");
		return html.replace(run, (all) => {
			const items = { reo: [], eng: [] };
			const order = [];
			for (const m of all.matchAll(one)) { items[m[1]].push(m[2].trim()); order.push(m[1]); }
			// only a run the row pairing built in step (te reo line, English line, te reo line, …); a run that starts on the
			// English line or breaks the turn has lost a partner, so it stays as it is
			if (items.reo.length < min || items.reo.length !== items.eng.length || order.some((l, k) => l !== (k % 2 ? "eng" : "reo"))) return all;
			const ul = (lang) => `<ul ${lang}>\n${items[lang].map((x) => `<li>${x}</li>`).join("\n")}\n</ul>`;
			return `${ul("reo")}\n${ul("eng")}\n`;
		});
	}

	/**
	 * THE CLOSING «WHAT HAVE I LEARNED?» TABLE IS THE LESSON'S OWN SECTION. Its row «[H2] What have I learned? ║ [H2] He aha tāku i
	 * ako ai?» heads a two-language section whose last cells hold the learner's tick list; the word «[Checklist]» in a cell made
	 * the whole table an unbuilt interactive. It stays content: a header row whose two labels are typed the wrong way round is put
	 * right, and the lines after «[Checklist]» typed without bullets become the list LearntTickBox builds.
	 * Data flag: elements.dual_language.learnt_tick_box.section_table   Env toggle: LEARNTTABLE_OFF
	 *
	 * @param {Object} block - a table block (its rows are made ready in place)
	 * @param {string} type - the interactive the table would be taken as
	 * @returns {boolean} true when the table is such a section
	 */
	static LearntSectionTable(block, type) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.learnt_tick_box?.section_table;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "LEARNTTABLE_OFF"])) return false;
		const rows = block?.rows ?? [], bare = (s) => String(s ?? "").replace(/\u{1f534}|\[[^\]]*\]|[*_:]/gu, " ").replace(/\s+/g, " ").trim();
		const head = new RegExp(c.heading_pattern, "iu"), headReo = new RegExp(c.heading_reo_pattern, "iu");
		const at = rows.findIndex((r) => Array.isArray(r) && r.length >= 2 && head.test(bare(r[0])) && headReo.test(bare(r[1])));
		if (at < 0 || at > (c.max_heading_row ?? 3)) return false;
		if (rows.slice(0, at).some((r) => new RegExp(c.swapped_header[0], "iu").test(bare(r[0])) && new RegExp(c.swapped_header[1], "iu").test(bare(r[1])))) {
			rows[0][0] = "**English**"; rows[0][1] = "**Te Reo Māori**";
		}
		const sep = DataService.Data.InputDocRules?.table_markers?.in_cell_line_break ?? " / ", tag = new RegExp(c.list_tag_pattern, "iu"), mark = /^[\s*_]*[•☐☒☑]/u;
		for (const r of rows.slice(at + 1)) for (let k = 0; k < Math.min(r.length, 2); k++) {
			const segs = String(r[k] ?? "").split(sep);
			// a list line broken in two by a soft return («• E mōhio ana au ki ngā kupu e / tīmata ana ki te oro roa.») is one line
			for (let q = segs.length - 1; q > 0; q--) if (mark.test(segs[q - 1]) && !/[.!?:]\s*$/.test(bare(segs[q - 1])) && !mark.test(segs[q]) && /^\s*\p{Ll}/u.test(segs[q])) segs.splice(q - 1, 2, segs[q - 1].trimEnd() + (/(?:^|\s)\*{1,3}[^\s*][^*]*$/.test(segs[q - 1]) ? sep : " ") + segs[q].trim());   // «***mēnā / mehemea***»: the stroke is the writer's own
			r[k] = segs.join(sep);
			const t = segs.findIndex((s) => tag.test(s));
			if (t < 0) continue;
			const rest = segs.slice(t + 1).filter((s) => bare(s));
			if (rest.length >= 2 && !rest.some((s) => mark.test(s) || /\[/.test(s))) r[k] = [...segs.slice(0, t + 1), ...rest.map((s) => "• " + s.trim())].join(sep);
		}
		return (c.types ?? []).includes(type);
	}

	/**
	 * THE «TICK THE THINGS YOU HAVE LEARNT» LISTS ARE A TICK BOX (a whole-page pass). After the lead pair «Tohua ngā mea kua
	 * akona e koe …» / «Tick the things that you have learnt about …», the writer's two bulleted lists (one a language) are the
	 * learner's tick list: six of the seven pool modules that type it publish a selection box, five with one list a language,
	 * each item select="tick" (PMT101_3_0, TRR111_5.0, TRR109_5.0); PageForge built two plain lists. The pair of lists right after
	 * an English lead that matches the data's pattern becomes the box: the te reo list, then the English list, as ordered lists.
	 * Data flag: elements.dual_language.learnt_tick_box   Env toggle: TICKLEARNTBOX_OFF
	 *
	 * @param {string} html - the assembled page
	 * @returns {string} the page with each such list pair built as a selection box
	 */
	static LearntTickBox(html) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.learnt_tick_box;
		if (!c || c.enabled === false || !c.lead_pattern || typeof html !== "string" || html.indexOf(" reo>") < 0
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "TICKLEARNTBOX_OFF"])) return html;
		const lead = new RegExp(c.lead_pattern, "iu");
		const tl = c.trailing_line;
		const tailOn = !!tl && tl.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[tl.env ?? "TICKLEARNTTAIL_OFF"]);
		// under the heading «What have I learned?» the first pair of lists is the tick list, whatever sentence stands before it (section_table)
		const sc = c.section_table;
		if (sc && sc.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[sc.env ?? "LEARNTTABLE_OFF"])) {
			html = html.replace(new RegExp(/(<h[2-5] eng>(?=(?:<[^>]+>|\s)*@@)((?:(?!<\/h[2-5]>)[\s\S])*)<\/h[2-5]>)((?:(?!<h[2-5]\b|<[uo]l\b|class="activity|selectionBox)[\s\S])*(?:<h[3-5] reo>[^\n]*\n\s*<h[3-5] eng>(?:(?!<h[2-5]\b|<[uo]l\b|class="activity|selectionBox)[\s\S])*)?)<ul (reo|eng)>((?:(?!<\/?[uo]l\b)[\s\S])*)<\/ul>\s*((?:<p eng>(?:(?!<\/p>)[\s\S])*<\/p>\s*)?)<ul (reo|eng)>((?:(?!<\/?[uo]l\b)[\s\S])*)<\/ul>/.source.replace("@@", () => sc.heading_pattern.replace(/^\^/, "")), "gi"),
				(all, h, t, mid0, l1, in1, over, l2, in2) => {
					// one column holds a line more than the other: its last line over the list stands before both lists
					const mid = mid0 + over;
					if (l1 === l2 || !new RegExp(sc.heading_pattern, "iu").test(t.replace(/<[^>]+>/g, "").trim())) return all;
					const last = [...mid.matchAll(/<p eng>([\s\S]*?)<\/p>/g)].pop();
					// the words over it ask the learner to tick, or most of its English lines speak for the learner («I can …»)
					const say = [...(l1 === "eng" ? in1 : in2).matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1].replace(/<[^>]+>/g, "").trim());
					if (!new RegExp(sc.ask_pattern, "iu").test(mid.replace(/<[^>]+>/g, " ")) && say.filter((x) => new RegExp(sc.item_pattern, "iu").test(x)).length * 2 <= say.length) return all;
					if (last && lead.test(last[1].replace(/<[^>]+>/g, "").trim())) return all;
					const L = { [l1]: in1, [l2]: in2 }, ol = (lang) => Utils.FillTemplate(c.list_template, { lang, items: [...L[lang].matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => Utils.FillTemplate(c.item_template, { text: m[1].trim() })).join("\n") });
					return h + mid + Utils.FillTemplate(c.box_template, { lists: `${ol("reo")}\n${ol("eng")}` });
				});
		}
		return html.replace(/(<p eng>((?:(?!<\/p>)[\s\S])*)<\/p>\s*)<ul (reo|eng)>([\s\S]*?)<\/ul>\s*<ul (reo|eng)>([\s\S]*?)<\/ul>((\s*)<p reo>((?:(?!<\/p>)[\s\S])*)<\/p>\s*<p eng>((?:(?!<\/p>)[\s\S])*)<\/p>(?=\s*(?:<h[2-6]\b|<\/div>)))?/g,
			(all, leadHtml, leadText, l1, in1, l2, in2, tailAll, tailGap, tReo, tEng) => {
				const tailBack = tailAll ?? "";
				if (l1 === l2 || !lead.test(leadText.replace(/<[^>]+>/g, "").trim())) return all;
				if (/<ul\b|<ol\b/.test(in1 + in2)) return all;
				const items = (inner) => [...inner.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1].trim());
				const lists = { [l1]: items(in1), [l2]: items(in2) };
				if (lists.reo.length < (c.min_items ?? 2) || lists.eng.length < (c.min_items ?? 2)) return all;
				// THE UNBULLETED LAST LINE OF EACH COLUMN (learnt_tick_box.trailing_line; env TICKLEARNTTAIL_OFF): a sentence pair typed
				// without a bullet straight after the lists and before a heading («Mā roto mai i Te Tiriti o Waitangi …» / «Through Te
				// Tiriti o Waitangi we are guided …», PMT101 page 3) is each list's last item, as published; a bold label pair
				// («Te Reo Māori» / «English») or a pair that does not end a sentence is never taken.
				let taken = false;
				if (tailOn && tailAll) {
					const sentence = (x) => { const t = String(x).replace(/<[^>]+>/g, "").trim(); return /[.!?]$/.test(t) && !/^<b>[\s\S]*<\/b>$/.test(String(x).trim()) && t.split(/\s+/).length >= (tl.min_words ?? 4); };
					if (sentence(tReo) && sentence(tEng)) { lists.reo.push(tReo.trim()); lists.eng.push(tEng.trim()); taken = true; }
				}
				const ol = (lang) => Utils.FillTemplate(c.list_template, { lang, items: lists[lang].map((x) => Utils.FillTemplate(c.item_template, { text: x })).join("\n") });
				return leadHtml + Utils.FillTemplate(c.box_template, { lists: `${ol("reo")}\n${ol("eng")}` }) + (taken ? "" : tailBack);
			});
	}

	/**
	 * THE LIST IN THE OTHER LANGUAGE TAKES THAT LANGUAGE'S TAG (a whole-page pass). A tagged list pair — `<ul reo>…</ul>`
	 * then `<ul eng>…</ul>`, either order — whose reo-tagged list reads as English and whose eng-tagged list reads as te reo
	 * (the share of its words that fit the te reo orthography, data maori_word_pattern) was typed in the other columns: the
	 * two tags swap, so the language toggle shows each reader their own language. A pair that reads as its tags, or mixed,
	 * is left as it is.
	 * Data flag: elements.dual_language.lang_swap_lists   Env toggle: REOLANGSWAP_OFF
	 *
	 * @param {string} html - the assembled page
	 * @returns {string} the page with every inverted list pair's tags swapped
	 */
	static LangSwapLists(html) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.lang_swap_lists;
		if (!c || c.enabled === false || !c.maori_word_pattern || typeof html !== "string" || html.indexOf(" reo>") < 0
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOLANGSWAP_OFF"])) return html;
		const word = new RegExp(c.maori_word_pattern, "u");
		const share = (inner) => {
			const ws = (inner.toLowerCase().replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/g, " ").match(/\p{L}+/gu) ?? [])
				.filter((w) => [...w].length >= (c.min_letters ?? 3));
			return ws.length < (c.min_words ?? 2) ? null : ws.filter((w) => word.test(w)).length / ws.length;
		};
		return html.replace(/<(ul|ol) (reo|eng)>([\s\S]*?)<\/\1>(\s*)<(ul|ol) (reo|eng)>([\s\S]*?)<\/\5>/g,
			(m0, t1, l1, in1, gap, t2, l2, in2) => {
				if (l1 === l2) return m0;
				const s1 = share(in1), s2 = share(in2);
				if (s1 === null || s2 === null) return m0;
				const reoS = l1 === "reo" ? s1 : s2, engS = l1 === "reo" ? s2 : s1;
				if (reoS > (c.reo_max ?? 0.2) || engS < (c.eng_min ?? 0.8)) return m0;
				return `<${t1} ${l2}>${in1}</${t1}>${gap}<${t2} ${l1}>${in2}</${t2}>`;
			});
	}

	/**
	 * Joins a soft line break the writer typed in the middle of a sentence: the part before has
	 * at least min_words words and ends in a letter, the part after is at most max_words_after words, starts in lower case and closes
	 * the sentence. Bold/italic markers and red spans are ignored when the parts are read; a part
	 * holding a red span or a bracketed tag is never joined. Data: dual_language.soft_break_join.
	 */
	static #softBreakJoin(cell) {
		const cfg = DataService.Data.EmitTemplates?.elements?.dual_language?.soft_break_join;
		if (!cfg || cfg.enabled === false || typeof cell !== "string") return cell;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "REOSOFTJOIN_OFF"]) return cell;
		const sep = DataService.Data.InputDocRules?.table_markers?.in_cell_line_break ?? " / ";
		if (!cell.includes(sep)) return cell;
		const endRe = new RegExp(cfg.before_end_pattern, "u"), nextRe = new RegExp(cfg.after_pattern, "u");
		const bare = (s) => String(s).replace(/[*_]+/g, "").replace(/\s+/g, " ").trim();
		const plain = (s) => !/\u{1f534}|\[/u.test(s);
		const segs = cell.split(sep), out = [segs[0]];
		for (let i = 1; i < segs.length; i++) {
			const prev = out[out.length - 1], cur = segs[i], pb = bare(prev), cb = bare(cur);
			if (plain(prev) && plain(cur) && pb.split(" ").filter(Boolean).length >= (cfg.min_words ?? 3) && endRe.test(pb) && nextRe.test(cb) && cb.split(" ").length <= (cfg.max_words_after ?? 3)) {
				// one emphasis run on each side («*He whakaaro … te* / *mokopuna.*») becomes one run
				const a = prev.replace(/\s+$/, ""), z = cur.replace(/^\s+/, ""), mk = (a.match(/[*_]+$/) ?? [""])[0];
				out[out.length - 1] = mk && z.startsWith(mk) ? a.slice(0, -mk.length) + " " + z.slice(mk.length) : a + " " + z;
			}
			else out.push(cur);
		}
		return out.join(sep);
	}
	/**
	 * Splits ONE bilingual table cell (which may mix ordinary text with
	 * `[Item]`/`[Image]`/`[Audio]`/`[video]` markers) into two separate
	 * output streams: rendered TEXT elements and rendered MEDIA embeds.
	 *
	 * HOW: text goes through ListsAndRuns.renderBlackText (the same
	 * shared headings/body/list rendering logic used everywhere else, so
	 * a `[H#]`/`[Body]` tag inside the cell is handled identically to how
	 * it would be outside a bilingual table); media markers become their
	 * placeholder embeds directly, specifically so an `[Item]`/`[Audio]`/
	 * `[video]` tag can never leak into the page as raw, unrendered text.
	 *
	 * @param {string} cell - the raw cell text (English or Māori)
	 * @param {ConversionRun} run - the current run
	 * @param {TagNormaliser} norm - resolves any `[Tag]` markers found in the cell
	 * @returns {{text: string[], media: string[]}} the rendered text elements and media embeds, each in source order
	 */
	static bilingualSplit(cell, run, norm, wtPage = null, links = null) {
		// a line broken in the middle of a sentence is one paragraph (dual_language.soft_break_join; env in its block)
		cell = this.#softBreakJoin(cell);
		const text = [], media = [], buf = [];
		// Each media embed remembers how many text elements preceded it in the
		// cell (mediaPos), so bilingualRows can put it back IN PLACE between the paragraphs
		// (data dual_language.media_in_place; env REOMEDIAPOS_OFF) instead of after them all.
		// An embed whose own rule puts it back where the writer typed it even with that rule off records it (mediaHere).
		const mpos = [], mhere = [];
		const pushM = (x, here = false) => { media.push(x); mpos.push(text.length); mhere.push(!!here); };
		const flush = () => { if (buf.length) { for (const h of ListsAndRuns.renderBlackText(buf.join("\n"), run)) text.push(h); buf.length = 0; } };
		// KB 01E / 04B "Audio Image" (data dual_language.audio_image_tag; env
		// AUDIOIMGTAG_OFF): the writer's `[Audio Image]` / `[Audio Image Hover]` tag followed by its
		// `[Item N] [Image] desc` and `[Item N] [Audio] name` lines is ONE clickable image that plays
		// its audio — `div.audioImage > div#{name}.audioImageOption > img` — not an audio player,
		// an image and a second audio player. Units the source runs together (no text between)
		// share a grid row. A broken shape falls back to the three separate embeds.
		const ai = this.#audioImageCfg();
		const snm = DataService.Data.EmitTemplates.body_region?.cell_image_link_match?.short_names;   // the picture beside a sound is named by its link (env CELLPICNAME_OFF)
		const aiLinks = snm && snm.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[snm.env ?? "CELLPICNAME_OFF"]) ? this.#cellImageLinks(links) : null;
		let aiPend = null, aiGroup = 0;
		const aiUnits = [];   // { at: media index, group, html }
		const aiFail = () => {
			if (!aiPend) return;
			// a continuation (the tag already opened an earlier unit of this run) owes no audio player
			if (!aiPend.cont && !aiPend.hover) pushM('<audio preload="none" class="audioPlayer icon"></audio>');
			if (aiPend.imgPart) for (const x of TablesAndGrids.cellImage(aiPend.imgPart, run, aiLinks)) pushM(x);
			aiPend = null;
		};
		const aiName = (p) => p.replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\[[^\]]*\]/g, "").replace(/\*/g, "").replace(/\s+/g, " ").trim();
		// the template's field label beside a heading tag («[H3] Intro sentence: / Welcome …») is not the heading: it goes, and
		// a heading left with no words passes to the cell's next text part (dual_language.template_labels; env REOLABEL_OFF)
		const tl = DataService.Data.EmitTemplates?.elements?.dual_language?.template_labels;
		const tlRe = tl && tl.enabled !== false && tl.label_pattern
			&& !(typeof process !== "undefined" && process.env && process.env[tl.env || "REOLABEL_OFF"])
			? new RegExp(tl.label_pattern, "iu") : null;
		// the same template's LESSON field labels («Ingoa Akoranga:», «Lesson Title:») on their own toggle
		// (dual_language.template_labels.lesson_labels; env REOLESSONLABEL_OFF)
		const tlL = tl?.lesson_labels;
		const tlLRe = tl && tl.enabled !== false && tlL && tlL.enabled !== false && tlL.label_pattern
			&& !(typeof process !== "undefined" && process.env && (process.env[tl.env || "REOLABEL_OFF"] || process.env[tlL.env || "REOLESSONLABEL_OFF"]))
			? new RegExp(tlL.label_pattern, "iu") : null;
		// the ACTIVITY field labels («Ingoa Ngohe:», «Activity Title:») on their own toggle
		// (dual_language.template_labels.activity_labels; env REOACTLABEL_OFF)
		const tlA = tl?.activity_labels;
		const tlARe = tl && tl.enabled !== false && tlA && tlA.enabled !== false && tlA.label_pattern
			&& !(typeof process !== "undefined" && process.env && (process.env[tl.env || "REOLABEL_OFF"] || process.env[tlA.env || "REOACTLABEL_OFF"]))
			? new RegExp(tlA.label_pattern, "iu") : null;
		let headCarry = 0;
		const wl = DataService.Data.EmitTemplates?.elements?.dual_language?.widget_label_drop;
		const wlOn = !!wl && wl.enabled !== false && wl.lead_tag_pattern && wl.label_pattern
			&& !(typeof process !== "undefined" && process.env && process.env[wl.env || "REOWIDGETLABEL_OFF"]);
		const wlLead = wlOn ? new RegExp(wl.lead_tag_pattern, "i") : null;
		const wlLabel = wlOn ? new RegExp(wl.label_pattern, "i") : null;
		const al = DataService.Data.EmitTemplates?.elements?.dual_language?.audio_label_drop;
		const alRe = al && al.enabled !== false && al.pattern
			&& !(typeof process !== "undefined" && process.env && process.env[al.env ?? "REOAUDIOLABEL_OFF"])
			? new RegExp(al.pattern, "iu") : null;
		// the writer's ticked list keeps its ticked lines as list items (dual_language.tick_list; env REOTICKLIST_OFF)
		const tlc = this.#tickListCfg();
		// the template's tick box before an activity label is not the learner's (dual_language.tick_label; env REOTICKLABEL_OFF)
		const tbc = this.#tickLabelCfg();
		const cellParts0 = tbc ? this.#tickLabelParts(TablesAndGrids.cellParts(cell), tbc) : TablesAndGrids.cellParts(cell);
		const parts = tlc ? this.#tickListParts(cellParts0, tlc) : cellParts0;
		// the same parts with the writer's red markers still on them (cellParts strips them): a part that is wholly red
		// prose is the writer's note, read below (dual_language.red_prose_note); when the two splits disagree in
		// count the raw parts are not read
		const rawParts = this.#rawCellParts(cell);
		const rawOk = rawParts.length === parts.length;
		// the carousel typed in the cell: its tag + slides are ONE media embed (dual_language.carousel_tag; env REOCAROUSEL_OFF)
		const cc = this.#carouselCfg();
		const carRuns = cc ? this.#carouselRuns(parts, cc) : new Map();
		// the dropbox request part → the upload button (dual_language.dropbox_button; env REODROPBOX_OFF)
		const dbx = this.#dropboxCfg();
		// the «[Button] [Go to PDF]» part + its document part → the document's button (dual_language.pdf_button; env REOPDFBUTTON_OFF)
		const pdfb = this.#pdfButtonCfg();
		// the audio marker part a heading-word unit has already taken, and the units whose audio goes on the word inside the
		// prose that follows (dual_language.audio_word.heading_word; env REOAUDIOHEAD_OFF)
		const _ahSkip = new Set(), _ahInline = [];
		for (let pi = 0; pi < parts.length; pi++) {
			let part = parts[pi];
			const cr = carRuns.get(pi);
			if (cr) {
				if (ai) { aiFail(); aiGroup++; }
				flush(); pushM(this.#carouselHtml(cr, cc, ai, run));
				pi = cr.end - 1;
				continue;
			}
			// a part that opens with a red label and goes on in black — «Note to CS – link to possible layout of the poem» +
			// the poem's link — lifts the label to the note and keeps the black remainder as the part
			// (dual_language.red_prose_note.mixed_lead; env REOREDLEAD_OFF)
			const rml = rawOk ? this.#redLeadNote(rawParts[pi], run) : null;
			if (rml) { flush(); if (rml.note) text.push(rml.note); part = rml.rest; }
			const low = part.toLowerCase();
			// a cell part that is entirely RED prose with no tag is the writer's note to Creative Services — the retained
			// Writers Note, never learner text (dual_language.red_prose_note; env REOREDNOTE_OFF)
			const rpn = rawOk ? this.#redProseNote(rawParts[pi], run) : null;
			if (rpn !== null) { flush(); if (rpn) text.push(rpn); continue; }
			if (ai) {
				if (ai.re.test(part) && !aiName(part.replace(ai.re, ""))) {
					aiFail(); flush(); aiPend = { imgPart: null }; continue;
				}
				// a hover spelling of the tag opens a unit only when an image part follows within the lookahead; a hover
				// tag with audio alone is left as it is, and a hover-opened unit owes no audio player if its audio never
				// comes (data audio_image_tag.hover_spellings; env AUDIOHOVERTAG_OFF)
				if (ai.hover && ai.hover.re.test(part) && !aiName(part.replace(ai.hover.re, ""))
					&& parts.slice(pi + 1, pi + 1 + ai.hover.ahead).some((p) => /\[\s*(?:item[^\]]*\]\s*\[\s*)?(?:image|photo)\s*\]/i.test(p))) {
					aiFail(); flush(); aiPend = { imgPart: null, hover: true }; continue;
				}
				if (aiPend) {
					const isImg = /\[\s*(?:item[^\]]*\]\s*\[\s*)?(?:image|photo)\s*\]/.test(low);
					const isAud = /\[\s*(?:item[^\]]*\]\s*\[\s*)?audio\s*\]/.test(low);
					if (isImg && !aiPend.imgPart) { aiPend.imgPart = part; continue; }
					if (isAud && aiPend.imgPart && aiName(part)) {
						const img = TablesAndGrids.cellImage(aiPend.imgPart, run, aiLinks).join("\n");
						aiUnits.push({ at: media.length, group: aiGroup, html: Utils.FillTemplate(ai.unit,
							{ name: Utils.EscapeHtml(aiName(part)), img }) });
						pushM(null);   // the unit's slot — composed into its row below
						// the tag opens a RUN: a further image + audio pair straight after it (TRR113's
						// "[AudioImage Hover] u … e") is the next unit of the same row
						aiPend = { imgPart: null, cont: true }; continue;
					}
					if (aiPend.cont && !aiPend.imgPart) aiPend = null;   // the run simply ended
					else aiFail();
				}
				aiGroup++;   // any part that is not a unit's own line ends the current grid row
			}
			const m = part.match(/^\[([^\]]+)\]\s*([\s\S]*)$/);
			let canon = null, rest = part;
			if (m) { try { canon = norm.Parse(`[${m[1]}]`)?.primary?.tag ?? null; } catch { canon = null; } rest = m[2]; }
			// the writer's «[Button] [Go to PDF]» with the document named on the next part («[Item 48][PDF] Ngā Kiwi Pages») is
			// ONE button labelled with the document's title (dual_language.pdf_button; env REOPDFBUTTON_OFF)
			const pdfBtn = pdfb ? this.#pdfButton(part, parts[pi + 1], pdfb, links, run) : null;
			if (pdfBtn) { flush(); pushM(pdfBtn, pdfb.inPlace); pi++; continue; }
			if (/\[\s*(?:item[^\]]*\]\s*\[\s*)?(?:image|photo)\s*\]/.test(low)) {
				// the picture is named from the table's link on its words (an iStock picture keeps its id) —
				// dual_language.cell_image_links; env REOCELLIMGLINK_OFF
				flush();
				const pl = this.#pictureLine(part, parts[pi + 1], links);
				if (pl) {
					for (const x of TablesAndGrids.cellImage(pl.url, run)) pushM(x);
					if (pl.next) pi++;
					if (pl.rest) buf.push(pl.rest);
					else if (pl.word) buf.push(pl.word);
					continue;
				}
				const imgF = TablesAndGrids.cellImage(part, run, this.#cellImageLinks(links));
				// the writer's WORD before the picture's marker is written under the picture (dual_language.image_word;
				// env REOIMGWORD_OFF); a part with no word keeps the picture alone
				const iw = imgF.length ? this.#imageWord(part) : null;
				if (iw) imgF[imgF.length - 1] += "\n" + iw;
				for (const x of imgF) pushM(x);
			} else if (/\[\s*(?:item[^\]]*\]\s*\[\s*)?audio[^\]]*\]/.test(low)) {
				flush();
				// a marker the heading-word unit before it has taken renders nothing (audio_word.heading_word)
				if (_ahSkip.has(pi)) continue;
				// the writer's WORD before the audio marker is the KB's inline audio trigger (dual_language.audio_word;
				// env REOAUDIOWORD_OFF); a part with no word keeps the audio player
				const aw = this.#audioWord(part);
				pushM(aw ?? '<audio preload="none" class="audioPlayer icon"></audio>');
			} else if (/\[\s*(?:item[^\]]*\]\s*\[\s*)?video[^\]]*\]/.test(low)) {
				// a numbered part's Media List row gives the frame its address — the body path's embed
				// (dual_language.video_media_list_row; env REOVIDEOMLROW_OFF)
				const ve = this.#videoRowEmbed(part, run, norm, wtPage);
				if (ve) { flush(); pushM(ve); continue; }
				// the writer's own hyperlink on the part's words gives the frame its address when no row does
				// (dual_language.video_part_link; env REOVIDEOLINK_OFF)
				const vl = this.#videoPartLink(part, links, run, norm);
				if (vl) { flush(); pushM(vl); continue; }
				// the frame keeps its place; the red missing-source flag naming the writer's own line goes before it
				// (dual_language.video_no_source; env REOVIDEONOURL_OFF)
				const vf = this.#videoNoSourceFlag(part, run);
				flush(); pushM(`${vf ? vf + "\n" : ""}<div class="videoSection ratio ratio-16x9">\n<iframe></iframe>\n</div>`);
			} else if (dbx && dbx.re.test(part)) {
				// the writer's dropbox request — «[Button] [Dropbox]», a bare «[Dropbox]» — is the KB upload button, built once
				flush(); pushM(this.#dropboxButton(part, dbx, run));
			} else if (canon && /^(?:h[1-6]|heading|activity heading)$/.test(canon)) {
				flush();
				const digit = /^h\d$/.test(canon) ? parseInt(canon[1], 10) : 2;
				const lvl = Math.min(Math.max(digit, 2), 5);
				let t = (norm.RenderText(part) || rest.trim() || "").replace(/\*/g, "").trim();
				if (tlRe && tlRe.test(t)) {
					t = t.replace(tlRe, "").trim();
					if (!t) { headCarry = lvl; continue; }
				}
				if (tlLRe && tlLRe.test(t)) {
					t = t.replace(tlLRe, "").trim();
					if (!t) { headCarry = lvl; continue; }
				}
				if (tlARe && tlARe.test(t)) {
					t = t.replace(tlARe, "").trim();
					if (!t) { headCarry = lvl; continue; }
				}
				// THE HEADING WORD THAT PLAYS ITS AUDIO: a short heading whose next part is the bare audio marker is the
				// word with its speaker button (dual_language.audio_word.heading_word; env REOAUDIOHEAD_OFF)
				const hw = t ? this.#headingAudioWord(t, parts[pi + 1]) : null;
				if (hw) {
					// the word that recurs in the prose after the marker carries its audio THERE, inline (the gold's form for an
					// activity's title word); a word the prose does not repeat is the big-word line
					const inl = this.#headingAudioInline(t, parts[pi + 2]);
					if (inl) _ahInline.push({ ...inl, from: text.length }); else text.push(hw);
					_ahSkip.add(pi + 1);
					continue;
				}
				if (t) text.push(this.pinClosingHeadings(`<h${lvl}>${ListsAndRuns.inlineMarkup(t)}</h${lvl}>`));
			} else if (headCarry && !/^\s*\[[^\]]+\]\s*$/.test(part) && (canon ? rest : part).replace(/\[[^\]]*\]|\u{1f534}|\*/gu, "").trim()) {
				// the heading the label stood in for: this part's words
				flush();
				let t = canon ? rest : part;
				let mm;
				while ((mm = t.match(/^\s*\[[^\]]+\]\s*/))) t = t.slice(mm[0].length);
				t = t.replace(/\*/g, "").trim();
				text.push(this.pinClosingHeadings(`<h${headCarry}>${ListsAndRuns.inlineMarkup(t)}</h${headCarry}>`));
				headCarry = 0;
			} else {
				// Strip every leading non-media [tag] so none of them can leak into the
				// rendered text — not just the FIRST one, but a whole run of CONSECUTIVE
				// leading tags. This matters because, when the over-capture guard lets a
				// content table unfold as ordinary bilingual prose, the writer's own inline
				// widget reference (e.g. "[Interactive] [Flipcard]/[Carousel]", usually its
				// own " / "-separated part of the cell) would otherwise leak its SECOND tag
				// even after the cell's normal leading prefix tag was already stripped. So
				// the cell's own prefix tag AND any inline widget-reference tag are both
				// stripped here, one after another; the surrounding prose text itself is
				// always kept. (A widget tag that shows up mid-sentence rather than at the
				// very start is handled separately, by ListsAndRuns.renderBlackText.)
				let t = canon ? rest : part;
				let mm;
				while ((mm = t.match(/^\s*\[[^\]]+\]\s*/))) t = t.slice(mm[0].length);
				// the widget tag's own words («[Interactive] Carousel») are its label, not prose (dual_language.widget_label_drop)
				if (wlLead && wlLead.test(part.trim()) && wlLabel.test(t.replace(/\*/g, "").trim())) continue;
				const wm = wl?.more;   // the other names writers give a widget, and how its card is to look (widget_label_drop.more; env REOWIDGETWORD_OFF)
				if (wm?.enabled && !(typeof process !== "undefined" && process.env && process.env[wm.env]) && new RegExp(wm.lead, "i").test(part.trim()) && new RegExp(wm.label, "iu").test(t.replace(/\*/g, "").trim())) continue;
				// the writer's request for a sound file («audio - ha») is the developer's, never a line of the learner's page (dual_language.audio_label_drop)
				if (alRe && alRe.test(t.replace(/\*/g, "").trim())) continue;
				buf.push(t);
			}
		}
		flush();
		// the heading-word units whose audio goes on the word in the prose: the first paragraph after the unit that carries
		// the word gets the inline trigger on its first occurrence (audio_word.heading_word.inline_form)
		for (const u of _ahInline) {
			for (let k = u.from; k < text.length; k++) {
				const woven = this.#weaveAudioTrigger(text[k], u.word, u.name, u.form);
				if (woven) { text[k] = woven; break; }
			}
		}
		if (ai) {
			aiFail();
			if (aiUnits.length) {
				// A run of units in one group is ONE grid row (the column class by the
				// run's size — data audio_image_tag.group_cols); a lone unit stands bare.
				const byGroup = new Map();
				for (const u of aiUnits) { if (!byGroup.has(u.group)) byGroup.set(u.group, []); byGroup.get(u.group).push(u); }
				for (const us of byGroup.values()) {
					if (us.length === 1) { media[us[0].at] = us[0].html; continue; }
					const col = ai.cols[String(us.length)] ?? ai.cols.default ?? "col-md-3 col-6";
					media[us[0].at] = `<div class="row">\n${us.map((u) => `<div class="${col}">\n${u.html}\n</div>`).join("\n")}\n</div>`;
				}
			}
			const keep = media.map((x) => x !== null);
			return { text, media: media.filter((x, k) => keep[k]), mediaPos: mpos.filter((x, k) => keep[k]), mediaHere: mhere.filter((x, k) => keep[k]) };
		}
		return { text, media, mediaPos: mpos, mediaHere: mhere };
	};

	/**
	 * AN ALERT TYPED AS A TABLE ROW: both language cells open with the same callout tag and a short title, and both cells
	 * of the next row open with [Body]. The pair renders as the catalogue's box, reo / English interleaved per element.
	 * Data dual_language.row_callout (tags, title_max_words, body_pattern); env REOROWALERT_OFF.
	 * @param {Array} rows - the table's rows
	 * @param {number} r - the row to test
	 * @param {ConversionRun} run - the run
	 * @param {TagNormaliser} norm - the run's normaliser
	 * @param {Object} block - the table block
	 * @returns {string|null} the box's HTML, or null when the row is not this shape
	 */
	static #rowCallout(rows, r, run, norm, block) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.row_callout;
		if (!c || c.enabled === false || !norm
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOROWALERT_OFF"])) return null;
		const row = rows[r], next = rows[r + 1];
		if (!Array.isArray(row) || row.length < 2 || !Array.isArray(next) || next.length < 2) return null;
		const clean = (x) => String(x ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]|\*/gu, "").trim();
		const tagOf = (x) => {
			const m = clean(x).match(/^\[([^\]]+)\]/);
			if (!m) return null;
			try { return norm.Parse(`[${m[1]}]`)?.primary?.tag ?? null; } catch { return null; }
		};
		const tag = tagOf(row[0]);
		if (!tag || tag !== tagOf(row[1]) || !(c.tags ?? []).includes(tag)) return null;
		const body = new RegExp(c.body_pattern, "i");
		// THE PICTURE-LED FORM: both cells of the next row open with a picture item (and the writer's layout note) before their
		// [Body] — the alert's heading pair, then the picture in a narrow column beside its lines (row_callout.picture_lead;
		// env REOROWALERTPIC_OFF)
		const pl = c.picture_lead;
		let picLed = false;
		if (!body.test(clean(next[0])) || !body.test(clean(next[1]))) {
			if (!pl || pl.enabled === false || (typeof process !== "undefined" && process.env && process.env[pl.env ?? "REOROWALERTPIC_OFF"])) return null;
			const lead = new RegExp(pl.lead_pattern, "i"), inCell = new RegExp(pl.body_in_cell_pattern, "i");
			if (!next.slice(0, 2).every((x) => lead.test(clean(x)) && inCell.test(clean(x)))) return null;
			picLed = true;
		}
		// A NOTE TYPED UNDER THE ALERT'S TITLE IN THE SAME CELL («[Alert Solid] / Remember / [Supervisors note] Learning about …») is
		// the adult's note, not the alert's words: it leaves the title (and the title's word count) and renders as the supervisor
		// panel before the box (row_callout.note_split; env NESTEDTBL_OFF)
		const ns = c.note_split;
		const nsOn = !!ns && ns.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[ns.env ?? "NESTEDTBL_OFF"]);
		const notes = [];
		let head = row;
		if (nsOn) {
			const sep = DataService.Data.InputDocRules?.table_markers?.in_cell_line_break ?? " / ";
			const cut = (x) => {
				const segs = String(x ?? "").split(sep);
				const k = segs.findIndex((s, i) => i > 0 && (ns.note_tags ?? []).includes(tagOf(s)));
				return k < 0 ? [x, null] : [segs.slice(0, k).join(sep), segs.slice(k).join(sep)];
			};
			const [e0, eN] = cut(row[0]), [r0, rN] = cut(row[1]);
			if (eN || rN) {
				head = [e0, r0, ...row.slice(2)];
				const strip = (x) => String(x ?? "").replace(/^\s*\u{1f534}\[RED TEXT\]\s*\[[^\]]*\]\s*\[\/RED TEXT\]\u{1f534}\s*/u, "");
				const R = this.bilingualSplit(strip(rN), run, norm, block?.wtPage, block?.links);
				const E = this.bilingualSplit(strip(eN), run, norm, block?.wtPage, block?.links);
				for (let i = 0; i < Math.max(R.text.length, E.text.length); i++) {
					if (i < R.text.length) notes.push(this.langAttr(R.text[i], "reo"));
					if (i < E.text.length) notes.push(this.langAttr(E.text[i], "eng"));
				}
			}
		}
		const words = (x) => clean(x).replace(/^\[[^\]]*\]/, "").replace(/\//g, " ").trim().split(/\s+/).filter(Boolean).length;
		const max = c.title_max_words ?? 6;
		if (words(head[0]) > max || words(head[1]) > max) return null;
		const def = DataService.Data.EmitTemplates.callouts?.by_tag?.[tag];
		if (!def?.open) return null;
		const sc = DataService.Data.EmitTemplates.activity_wrapper?.super_content;
		const panel = notes.length && sc?.panel_open ? `${sc.panel_open}\n${notes.join("\n")}\n${sc.panel_close}\n` : "";
		if (picLed) {
			// the heading pair (the title's words after the tag), then a row: the picture's column and the lines' column, reo then English
			const title = (x) => ListsAndRuns.inlineMarkup(String(x ?? "").replace(/\u{1f534}\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}/gu, "")
				.replace(/\*+/g, "").replace(/\s+/g, " ").trim());
			const he = pl.head_element ?? "h4";
			const R =this.bilingualSplit(next[1], run, norm, block?.wtPage, block?.links);
			const E = this.bilingualSplit(next[0], run, norm, block?.wtPage, block?.links);
			const drop = pl.drop_text_pattern ? new RegExp(pl.drop_text_pattern, "i") : null;
			const keep = (h) => !(drop && drop.test(String(h).replace(/<[^>]+>/g, " ").trim()));
			const lines = [...R.text.filter(keep).map((h) => this.langAttr(h, "reo")), ...E.text.filter(keep).map((h) => this.langAttr(h, "eng"))];
			const pics = R.media.length ? R.media : E.media;
			// the writer-digit marker pins the pair at its level through the page's heading re-levelling (the pass strips it)
			const wd = pl.pin_heading !== false ? ` data-wd="${he.replace(/\D/g, "")}"` : "";
			const heads = `<${he}${wd} reo>${title(head[1])}</${he}>\n<${he}${wd} eng>${title(head[0])}</${he}>`;
			const inner = pics.length
				? `<div class="row">\n<div class="${pl.picture_column ?? "col-md-4 col-12"}">\n${pics.join("\n")}\n</div>\n<div class="${pl.text_column ?? "col-md-8 col-12"}">\n${lines.join("\n")}\n</div>\n</div>`
				: `<div class="row">\n<div class="col-12">\n${lines.join("\n")}\n</div>\n</div>`;
			return `${panel}${Utils.FillTemplate(def.open, { modifiers: "" })}\n${heads}\n${inner}\n${def.close}`;
		}
		const parts = [];
		for (const x of [head, next]) {
			const R = this.bilingualSplit(x[1], run, norm, block?.wtPage, block?.links);
			const E = this.bilingualSplit(x[0], run, norm, block?.wtPage, block?.links);
			for (let i = 0; i < Math.max(R.text.length, E.text.length); i++) {
				if (i < R.text.length) parts.push(this.langAttr(R.text[i], "reo"));
				if (i < E.text.length) parts.push(this.langAttr(E.text[i], "eng"));
			}
			parts.push(...(R.media.length ? R.media : E.media));
		}
		return `${panel}${Utils.FillTemplate(def.open, { modifiers: "" })}\n<div class="row">\n<div class="col-12">\n${parts.join("\n")}\n</div>\n</div>\n${def.close}`;
	};

	/**
	 * A WIDGET'S DATA TABLE: every word of the header row is the writer's red label («Sentence ║ Audio Image ║ Picture»), with
	 * data rows under it. The columns name a widget's fields, not two languages. A card table the face-card rule builds and
	 * a row of structural lead tags are not this shape. Data dual_language.widget_data_table; env REOWIDGETDATA_OFF.
	 * @param {Object} block - a table block
	 * @returns {boolean} true when the table is widget data
	 */
	static #isWidgetDataTable(block) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.widget_data_table;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOWIDGETDATA_OFF"])) return false;
		const rows = block?.rows ?? [];
		if (rows.length < (c.min_rows ?? 2) || this.bilingualHeader(block)) return false;
		const redRun = /\u{1f534}\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}/gu;
		const plain = (x) => String(x ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\*/g, "").replace(/\s+/g, " ").trim();
		const cells = rows[0].filter((x) => plain(x));
		if (cells.length < (c.min_label_cells ?? 2)) return false;
		if (cells.some((x) => String(x).replace(redRun, "").replace(/\*/g, "").trim())) return false;
		const lead = new RegExp(c.tag_lead_pattern, "i");
		const maxWords = c.max_cell_words ?? 7;
		if (cells.some((x) => lead.test(plain(x)) || plain(x).split(" ").length > maxWords)) return false;
		const fc = this.#faceCardCfg();
		const head = rows[0].map(plain).join(" ");
		return !(fc && new RegExp(fc.front_pattern, "i").test(head) && new RegExp(fc.back_pattern, "i").test(head));
	};

	/**
	 * The data block dual_language.face_cards, or null when it is off (data flag / env REOFACECARD_OFF).
	 * @returns {Object|null}
	 */
	static #faceCardCfg() {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.face_cards;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOFACECARD_OFF"])) return null;
		// flip cards switched off in data/Interactive_Switches.json stay a placeholder here too
		if (!InteractiveBuilder.TypeIsOn("flipCard")) return null;
		return c;
	};

	/**
	 * A FLIP-CARD BUNDLE OF A CARD TABLE WHOSE HEADER NAMES THE FACES (a bilingual module's): the bundle's one face table
	 * builds the whole set (#faceCardSet, every row of the table); a table that only declares the widget («Activity Type: ║
	 * [Embedded] [Flipcard]» — no words once its tags and the declaration_pattern words are gone) goes with it. Any other
	 * member with words, a second set, or a set that leaves rows unread keeps the hand-off box (null).
	 * Data dual_language.face_cards; env REOFACECARD_OFF.
	 * @param {Object} bundle - the captured bundle
	 * @param {ConversionRun} run - the run
	 * @param {TagNormaliser} norm - the run's normaliser
	 * @returns {string|null} the card set's HTML, or null
	 */
	static FaceCardBundle(bundle, run, norm) {
		const fc = this.#faceCardCfg();
		if (!fc || bundle?.type !== "flipCard" || bundle?.extraTypes?.length) return null;
		const decl = new RegExp(fc.declaration_pattern ?? "^\\s*activity\\s*type\\s*:?\\s*$", "i");
		const words = (c) => String(c ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\[[^\]]*\]/g, " ")
			.replace(/\*/g, "").replace(/\s+/g, " ").trim();
		let html = null;
		for (const m of (bundle.memberItems ?? [])) {
			if (m?.type === "table") {
				const rows = m.block?.rows ?? [];
				const set = rows.length ? this.#faceCardSet(rows, 0, run, norm, m.block, fc, true) : null;
				if (set) {
					if (html !== null || set.end !== rows.length - 1) return null;
					html = set.html; m.block._faceCardsBuilt = true; continue;
				}
				if (rows.flat().map(words).some((w) => w && !decl.test(w))) return null;
				continue;
			}
			if (m?.type === "tag") { if (String(m.blackAfter ?? "").trim()) return null; continue; }
			if (m?.type === "black") { if (String(m.text ?? "").trim()) return null; continue; }
			return null;
		}
		// the set read every line of the bundle's tables: their red face labels are realised, not notes for the developer
		if (html !== null) bundle.realisedTables = true;
		return html;
	};

	/** A closing section the writer numbers like the activities before it («1.5» over «Kua oti | We've finished») is boxed like them
	 *  (section_grouping.box_every_section.numbered_closing; env REOCLOSEBOX_OFF). */
	static #seriesSection(bes, run, item) {
		// a series whose every numbered section, the closing one included, is published as an activity (box_every_section.whole_series; env REOBOXSERIES_OFF)
		const c = bes.whole_series;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOBOXSERIES_OFF"])) return false;
		return (c.code_prefixes ?? []).some((p) => String(run.moduleCode ?? "").startsWith(p)) && !!this.bilingualSectionNum(item?.block);
	}

	static #numberedClosing(bes, inner, item) {
		const c = bes.numbered_closing;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOCLOSEBOX_OFF"])) return false;
		// …unless the lesson's «What have I learned?» stands in the same section: that lesson is published with neither boxed (TRR111 lesson 5)
		if (c.not_with && inner.slice(4).some((x) => /<h[2-4]\b/i.test(x) && new RegExp(c.not_with, "i").test(String(x).replace(/<[^>]+>/g, " ")))) return false;
		return !!this.bilingualSectionNum(item?.block) && new RegExp(c.heading_pattern, "i").test(inner.slice(0, 4).join(" ").replace(/<[^>]+>/g, " "));
	}

	/**
	 * THE WORDS AFTER A PICTURE'S LINKED NAME ARE THE LESSON'S («[Item 6] [Image] Kaute It shows the number of people …», TRR203): the
	 * picture is the link the line opens with, on the tag's line or the one under it; what follows the name stays on the page. Null when
	 * nothing follows the name on the tag's own line. Data dual_language.picture_line; env REOPICLINE_OFF.
	 */
	static #pictureLine(part, next, links) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.picture_line;
		if (!c || c.enabled === false || !links?.length || (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOPICLINE_OFF"])) return null;
		const plain = (s) => String(s ?? "").replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?|\u{1f534}/gu, " ").replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
		const own = plain(plain(part).replace(/^[\s\S]*\]/, "")), under = !own && !/[[\]]/.test(plain(next)), line = under ? plain(next) : own;
		if (!line) return null;
		const host = new RegExp(c.host_pattern, "i"), low = line.toLowerCase();
		const hit = links.filter((l) => host.test(String(l?.target ?? "")) && plain(l.text)).filter((l) => { const t = plain(l.text).toLowerCase(); return low === t || low.startsWith(t + " "); })
			.sort((a, b) => plain(b.text).length - plain(a.text).length)[0];
		if (!hit) return null;
		const rest = line.slice(plain(hit.text).length).trim();
		if (/^\([^()]*\)\W*$/.test(rest)) return null;   // «( if needed)» is a word to the designer
		return under || rest.split(" ").length >= (c.min_words ?? 3) ? { url: hit.target, rest, next: under, word: under && !rest && line.split(" ").length <= (c.word_max ?? 0) ? line : "" } : null;   // «Ngeru» under its picture is the lesson's word
	}

	/**
	 * The table's links a bilingual cell picture is named from, or null when dual_language.cell_image_links is off (data
	 * flag / env REOCELLIMGLINK_OFF) — the picture then takes its words' slug, as before.
	 * @param {Array<Object>|null} links - the table block's hyperlinks
	 * @returns {Array<Object>|null}
	 */
	static #cellImageLinks(links) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.cell_image_links;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOCELLIMGLINK_OFF"])) return null;
		return links ?? null;
	};

	/**
	 * The words a table's embedded-widget test reads: its text, less the flip-card request whose set was built from it.
	 * @param {Object} block - a table block
	 * @returns {string}
	 */
	/** The writer's red words of a table and its line naming the interactive: the request a data table under it answers. */
	static #askText(block) {
		const t = (block?.rows ?? []).flatMap((r) => (Array.isArray(r) ? r : [])).map((x) => String(x ?? "")).join("\n");
		return [...t.matchAll(/\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu)].map((m) => m[1]).join(" ");
	}

	static #widgetText(block) {
		const t = String(block?.text || "");
		return block?._faceCardsBuilt ? t.replace(/\[\s*flip\s*-?\s*cards?\s*\]/gi, " ") : t;
	};

	/**
	 * THE CARD TABLE WHOSE HEADER NAMES THE FACES. At row r (or at the row after a lone «[Flipcard]» row), a header row
	 * with an «Image front» column and one «Text back» column — or an English and a Māori «Text back» column — opens a
	 * flip-card set: one card per following row, the front the row's picture, the back its words as reo then eng (one back
	 * column: the same words in both languages). The set ends at the first row with no picture on its front or no back
	 * words. Null when row r opens no set or no card reads.
	 * @param {Array<Array<string>>} rows - the table's rows
	 * @param {number} r - the row being read
	 * @param {ConversionRun} run - the run
	 * @param {TagNormaliser} norm - the run's normaliser
	 * @param {Object} block - the table block (its page and links)
	 * @param {Object} fc - the face_cards data block
	 * @param {boolean} [inBundle] - read inside a flip-card bundle (a bare «Image» / «Text» header counts)
	 * @returns {{html: string, end: number}|null} the set and the index of its last row
	 */
	static #faceCardSet(rows, r, run, norm, block, fc, inBundle = false) {
		const plain = (c) => String(c ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\*/g, "").replace(/\s+/g, " ").trim();
		const cellsOf = (row) => (Array.isArray(row) ? row : []).map(plain);
		const markerRe = new RegExp(fc.marker_row_pattern ?? "^\\s*\\[\\s*flip\\s*-?\\s*cards?\\s*\\]\\s*$", "i");
		let h = r;
		const lead = cellsOf(rows[r]).filter(Boolean);
		if (lead.length === 1 && markerRe.test(lead[0])) h = r + 1;
		const head = cellsOf(rows[h]);
		// inside a flip-card bundle the writer's own tag names the widget, so a bare «Image» / «Text» header names the faces too
		const either = (a, b) => (inBundle && b ? `(?:${a})|(?:${b})` : a);
		const frontRe = new RegExp(either(fc.front_pattern ?? "\\bimage\\s*\\(?\\s*front\\b", fc.bundle_front_pattern), "i");
		const backRe = new RegExp(either(fc.back_pattern ?? "\\btext\\s*\\(?\\s*back\\b", fc.bundle_back_pattern), "i");
		const fi = head.findIndex((c) => frontRe.test(c));
		const backs = head.map((c, i) => (backRe.test(c) ? i : -1)).filter((i) => i >= 0);
		if (fi < 0 || !backs.length) return null;
		const engRe = new RegExp(fc.english_pattern ?? "\\benglish\\b", "i");
		const reoRe = new RegExp(fc.maori_pattern ?? "\\bm(?:a|ā|aa)ori\\b", "i");
		const engCol = backs.find((i) => engRe.test(head[i])), reoCol = backs.find((i) => reoRe.test(head[i]));
		const pair = engCol !== undefined && reoCol !== undefined;
		if (!pair && backs.length !== 1) return null;
		const split = (c) => this.bilingualSplit(c ?? "", run, norm, block?.wtPage, block?.links);
		const cards = [];
		let k = h + 1;
		for (; k < rows.length; k++) {
			const row = Array.isArray(rows[k]) ? rows[k] : [];
			const F = split(row[fi]);
			if (!F.media.some((m) => /<img\b/.test(m))) break;
			let back;
			if (pair) {
				const R = split(row[reoCol]), E = split(row[engCol]);
				if (!R.text.length || !E.text.length || R.media.length || E.media.length) break;
				back = [...R.text.map((t) => this.langAttr(t, "reo")), ...E.text.map((t) => this.langAttr(t, "eng"))];
			} else {
				const B = split(row[backs[0]]);
				if (!B.text.length || B.media.length) break;
				back = [...B.text.map((t) => this.langAttr(t, "reo")), ...B.text.map((t) => this.langAttr(t, "eng"))];
			}
			// a front of ONE picture is named from its own words and the table's link on them (TablesAndGrids.cellImage: the
			// title-anchored address — an iStock picture keeps its iStock id, as the gold names it)
			const words = plain(row[fi]).replace(/\[[^\]]*\]/g, " ").replace(/_/g, "").replace(/\s+/g, " ").trim();
			const pictures = F.media.filter((m) => !/^\s*<!--/.test(m));
			const front = pictures.length === 1 && words ? TablesAndGrids.cellImage(words, run, block?.links ?? null).join("\n") : F.media.join("\n");
			cards.push(Utils.FillTemplate(fc.card, { front, back: back.join("\n"),
				backClass: pair ? (fc.pair_back_class ?? "") : (fc.single_back_class ?? "") }));
		}
		if (!cards.length) return null;
		return { html: [fc.container_open ?? "<div class=\"row flipCardsContainer\">", ...cards, fc.container_close ?? "</div>"].join("\n"), end: k - 1 };
	};

	/**
	 * KB 07B "Whakatauki / Proverb". The data block
	 * dual_language.proverb_box with its two heading patterns compiled, or null when it is off (data flag /
	 * env PROVERBBOX_OFF).
	 * @returns {{engRe: RegExp, reoRe: RegExp, open: string, close: string, authorMax: number}|null}
	 */
	static #proverbCfg() {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.proverb_box;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "PROVERBBOX_OFF"])) return null;
		return {
			engRe: new RegExp(c.eng_head_pattern ?? "^proverbs?\\s*:?$", "i"),
			reoRe: new RegExp(c.reo_head_pattern ?? "^(?:whakatauki|whakatauaki)\\s*:?$", "i"),
			open: c.open ?? "<div class=\"whakatauki\">", close: c.close ?? "</div>",
			authorMax: c.author_max_words ?? 6,
		};
	};

	/** Is this row the writer's `[H1] Proverb ║ [H1] Whakataukī | Whakatauākī:` heading? (col 1 English, col 2 Māori;
	 *  red markers, [tags] and bold stripped, diacritics folded) */
	static #isProverbHead(row, pv) {
		if (!Array.isArray(row) || row.length < 2) return false;
		const clean = (s) => Utils.Fold(String(s ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "")
			.replace(/\[[^\]]*\]/g, "").replace(/\*/g, ""));
		return pv.engRe.test(clean(row[0])) && pv.reoRe.test(clean(row[1]));
	};

	/**
	 * The proverb ROW (the one after the heading row) as ONE whakatauki box, the gold's form on the
	 * Bilingual modules: the proverb paragraph(s) — joined while a quote is still open (TRR203's two-line proverb) —
	 * bold / italic stripped, Māori first; a trailing short line (≤ author_max_words, no terminal punctuation) is the
	 * author (in both cells → `p > span reo + span eng`, the TRR102 gold; in one → a plain p); a heading-led cell keeps
	 * its heading + paragraphs inside, reo block then eng block (the TRR107 variation KB 07B names); any other
	 * paragraph is commentary AFTER the box (reo / eng interleaved — TRR114); media after that.
	 * @returns {string[]|null} the box HTML then the commentary / media fragments, or null when the row holds no text
	 */
	static #proverbBox(row, run, norm, pv) {
		if (!Array.isArray(row) || row.length < 2) return null;
		const R = this.bilingualSplit(row[1], run, norm), E = this.bilingualSplit(row[0], run, norm);
		if (!R.text.length && !E.text.length) return null;
		const plain = (h) => String(h).replace(/<[^>]+>/g, "").replace(/&quot;/g, "\"").replace(/&#0?39;|&apos;/g, "'")
			.replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
		const isP = (h) => /^\s*<p[\s>]/i.test(String(h));
		const isHead = (h) => /^\s*<h[1-6][\s>]/i.test(String(h));
		const inner = (h) => String(h).replace(/^\s*<p[^>]*>/i, "").replace(/<\/p>\s*$/i, "").trim();
		const unstyle = (h) => String(h).replace(/<\/?(?:b|strong|i|em)(?:\s[^>]*)?>/gi, "");
		const quotesOpen = (t) => ((t.replace(/[“”]/g, "\"").match(/"/g) || []).length % 2) === 1;
		const box = [], after = [];
		if ((R.text[0] && isHead(R.text[0])) || (E.text[0] && isHead(E.text[0]))) {
			for (const h of R.text) box.push(this.langAttr(unstyle(h), "reo"));
			for (const h of E.text) box.push(this.langAttr(unstyle(h), "eng"));
		} else {
			const part = (arr) => {
				if (!arr.length || !isP(arr[0])) return { prov: null, rest: arr.slice() };
				let i = 1, txt = inner(arr[0]);
				while (i < arr.length && isP(arr[i]) && quotesOpen(plain(txt))) { txt += " " + inner(arr[i]); i++; }
				return { prov: `<p>${unstyle(txt)}</p>`, rest: arr.slice(i) };
			};
			const r = part(R.text), e = part(E.text);
			if (!r.prov && !e.prov) return null;
			if (r.prov) box.push(this.langAttr(r.prov, "reo"));
			if (e.prov) box.push(this.langAttr(e.prov, "eng"));
			const short = (h) => isP(h) && plain(h).split(/\s+/).filter(Boolean).length <= pv.authorMax && !/[.?!]["”'’]?$/.test(plain(h));
			const lastR = r.rest.length && short(r.rest[r.rest.length - 1]) ? r.rest[r.rest.length - 1] : null;
			const lastE = e.rest.length && short(e.rest[e.rest.length - 1]) ? e.rest[e.rest.length - 1] : null;
			let author = null;
			if (lastR && lastE && plain(lastR) === plain(lastE)) author = `<p>${unstyle(inner(lastR))}</p>`;   // one name (PMT101's gold)
			else if (lastR && lastE) author = `<p><span reo>${unstyle(inner(lastR))}</span><span eng>${unstyle(inner(lastE))}</span></p>`;
			else if (lastR && !e.rest.length) author = `<p>${unstyle(inner(lastR))}</p>`;
			else if (lastE && !r.rest.length) author = `<p>${unstyle(inner(lastE))}</p>`;
			if (author) { box.push(author); if (lastR) r.rest.pop(); if (lastE) e.rest.pop(); }
			const n = Math.max(r.rest.length, e.rest.length);
			for (let k = 0; k < n; k++) {
				if (k < r.rest.length) after.push(this.langAttr(r.rest[k], "reo"));
				if (k < e.rest.length) after.push(this.langAttr(e.rest[k], "eng"));
			}
		}
		if (!box.length) return null;
		const media = R.media.length ? R.media : E.media;
		return [`${pv.open}\n${box.join("\n")}\n${pv.close}`, ...after, ...media];
	};

	/** dual_language.media_in_place is on (data flag; env REOMEDIAPOS_OFF). */
	static #mediaInPlaceOn() {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.media_in_place;
		return !!c && c.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[c.env ?? "REOMEDIAPOS_OFF"]);
	};

	/**
	 * The `[Audio Image]` tag config (Emit_Templates.elements.dual_language.
	 * audio_image_tag), or null when it is off (data flag / env AUDIOIMGTAG_OFF).
	 * @returns {{re: RegExp, unit: string, cols: Object}|null}
	 */
	/**
	 * THE WORD THAT PLAYS ITS AUDIO (KB 01E / 04B the inline audio trigger). A cell part whose
	 * writer's word stands BEFORE its `[Item N] [Audio]` marker («**teo** [Item 58] [Audio] …»,
	 * «[H2]toa [Item 9] [Audio] toa») renders that word as `span.audioTrigger` named by the word
	 * (spaces as underscores); a leading tag is the writer's size cue and is dropped. Returns null
	 * for a part with no such word (the audio player stays).
	 * Data flag: elements.dual_language.audio_word   Env toggle: REOAUDIOWORD_OFF
	 */
	static #audioWord(part) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.audio_word;
		if (!c || c.enabled === false || !c.lead_pattern || !c.form
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOAUDIOWORD_OFF"])) return null;
		const t = String(part ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, " ");
		const m = t.match(new RegExp(c.lead_pattern, "i"));
		if (!m) return null;
		// a stray half of a split red bracket («[Item 54 ]» typed over two runs) is never the word
		const lead = m[1].replace(/\s+/g, " ").trim().replace(/^[\]\s]+/, "").replace(/[[\s]+$/, "").trim();
		const plain = lead.replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
		if (!plain || /https?:\/\/|www\./i.test(plain) || plain.split(" ").length > (c.max_words ?? 4)) return null;
		const name = plain.replace(/[^\p{L}\p{M}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "_");
		if (!name) return null;
		return Utils.FillTemplate(c.form, { name: Utils.EscapeHtml(name), word: ListsAndRuns.inlineMarkup(lead) });
	}

	/**
	 * THE HEADING WORD THAT PLAYS ITS AUDIO (KB 01E: audio in a table cell is the audioButton). The TRR writer types
	 * the word as a heading part («[H2] **Haere rā**») and the audio as the NEXT part — the bare «[Item N] [Audio] …»
	 * marker with no word before it — under an «[AudioHover]» opener. The heading becomes the word beside its speaker
	 * button at heading size (the gold's `p.sassoonI-text` line) and the marker part renders nothing. Returns null
	 * when the heading is long, the next part is not a bare marker, or audio_word finds a word in that part.
	 * Data flag: elements.dual_language.audio_word.heading_word   Env toggle: REOAUDIOHEAD_OFF
	 */
	static #headingAudioWord(heading, nextPart) {
		const aw = DataService.Data.EmitTemplates?.elements?.dual_language?.audio_word;
		const c = aw?.heading_word;
		if (!aw || aw.enabled === false || !c || c.enabled === false || !c.marker_pattern || !c.form
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOAUDIOHEAD_OFF"])) return null;
		if (nextPart == null) return null;
		const nxt = String(nextPart).replace(/\u{1f534}|\[\/?RED TEXT\]/gu, " ");
		if (!new RegExp(c.marker_pattern, "i").test(nxt) || this.#audioWord(nextPart)) return null;
		const plain = String(heading).replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
		if (!plain || /[\[\]]/.test(plain) || plain.split(" ").length > (c.max_words ?? 4)) return null;
		const name = plain.replace(/[^\p{L}\p{M}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "_");
		if (!name) return null;
		return Utils.FillTemplate(c.form, { name: Utils.EscapeHtml(name), word: ListsAndRuns.inlineMarkup(plain) });
	}

	/**
	 * The heading-word unit whose word RECURS in the prose part after its marker («[Body] We say **‘haere rā’** when …»
	 * after «[H2] **Haere rā**»): its audio goes on that word inline, the gold's form for an activity's title word, and
	 * the big-word line is not emitted. Returns { word, name, form } or null (no prose part, or the word not in it).
	 * Data: audio_word.heading_word.inline_form (empty or missing = always the big-word line).
	 */
	static #headingAudioInline(heading, prosePart) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.audio_word?.heading_word;
		if (!c || !c.inline_form || prosePart == null) return null;
		const fold = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
		const plain = String(heading).replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
		const prose = String(prosePart).replace(/\u{1f534}|\[\/?RED TEXT\]/gu, " ").replace(/\[[^\]]*\]/g, " ").replace(/[*_]/g, "").replace(/\s+/g, " ");
		// the word as a WHOLE word («oa» is not the «oa» inside «ahakoa»)
		const esc = fold(plain).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		if (!plain || !new RegExp("(?:^|[^\\p{L}\\p{M}])" + esc + "(?![\\p{L}\\p{M}])", "u").test(fold(prose))) return null;
		const name = plain.replace(/[^\p{L}\p{M}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "_");
		return name ? { word: plain, name, form: c.inline_form } : null;
	}

	/**
	 * Weave the inline audio trigger onto the first occurrence of `word` in a rendered paragraph's TEXT (never inside a
	 * tag), macrons and case ignored. Returns the woven HTML, or null when the paragraph does not carry the word.
	 */
	static #weaveAudioTrigger(html, word, name, form) {
		if (!/^<p\b/i.test(String(html ?? ""))) return null;
		const fold = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
		const w = fold(word);
		const parts = String(html).split(/(<[^>]+>)/);   // text and tags alternate; tags start with "<"
		for (let i = 0; i < parts.length; i++) {
			if (parts[i].startsWith("<") || !parts[i]) continue;
			const f = fold(parts[i]);
			// the first WHOLE-word occurrence (a letter on either side is another word)
			let at = -1, from = 0;
			while ((at = f.indexOf(w, from)) >= 0) {
				const before = at > 0 ? f[at - 1] : " ", after = f[at + w.length] ?? " ";
				if (!/[\p{L}\p{M}]/u.test(before) && !/[\p{L}\p{M}]/u.test(after)) break;
				from = at + 1;
			}
			if (at < 0) continue;
			// the folded string has the same length as the source only when no combining marks were removed — map by
			// walking the source to the folded index
			let src = 0, seen = 0;
			while (src < parts[i].length && seen < at) { if (fold(parts[i][src]).length) seen++; src++; }
			let end = src, got = 0;
			while (end < parts[i].length && got < w.length) { got += fold(parts[i][end]).length; end++; }
			const hit = parts[i].slice(src, end);
			parts[i] = parts[i].slice(0, src) + Utils.FillTemplate(form, { name: Utils.EscapeHtml(name), word: hit }) + parts[i].slice(end);
			return parts.join("");
		}
		return null;
	}

	/**
	 * THE WORD UNDER ITS PICTURE. A cell part whose writer's word stands BEFORE its `[Item N] [Image]` marker
	 * («**tepetepe** [Item 3] [Image] __jellyfish__ …», «**Whakapapa** [Item 8] [Image] Family tree …») is a picture
	 * with that word written under it: the word as typed (its bold kept) in the data form, placed after the picture;
	 * a leading tag is the writer's size cue and is dropped. Returns null for a part with no such word (the picture
	 * stays alone).
	 * Data flag: elements.dual_language.image_word   Env toggle: REOIMGWORD_OFF
	 */
	static #imageWord(part) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.image_word;
		if (!c || c.enabled === false || !c.lead_pattern || !c.form
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOIMGWORD_OFF"])) return null;
		const t = String(part ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, " ");
		const m = t.match(new RegExp(c.lead_pattern, "i"));
		if (!m) return null;
		const glyphs = c.strip_glyphs ? new RegExp(c.strip_glyphs, "gu") : null;
		let lead = m[1].replace(/\s+/g, " ").trim().replace(/^[\]\s]+/, "").replace(/[[\s]+$/, "");
		if (glyphs) lead = lead.replace(glyphs, "");
		lead = lead.trim();
		const plain = lead.replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
		if (!plain || !/\p{L}/u.test(plain) || /https?:\/\/|www\./i.test(plain) || plain.split(" ").length > (c.max_words ?? 4)) return null;
		return Utils.FillTemplate(c.form, { word: ListsAndRuns.inlineMarkup(lead) });
	}

	/**
	 * How many rows at the head of a bundle's member table are the writer's one-cell [Activity: Embedded] marker: 1 or 0
	 * (data section_grouping.bundle_handoff.lead_prose.marker_row; env BILLEADMARKER_OFF).
	 *
	 * @param {Object} block - the table block
	 * @param {Object} cfg - the lead_prose data block
	 * @returns {number} the marker rows to skip
	 */
	static #leadMarkerRows(block, cfg) {
		const c = cfg?.marker_row;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "BILLEADMARKER_OFF"])) return 0;
		const row = block?.rows?.[0];
		if (!Array.isArray(row)) return 0;
		const cells = row.map((x) => String(x ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]|\*/gu, "").trim()).filter(Boolean);
		return cells.length === 1 && this.activityMarkerRe.test(cells[0]) ? 1 : 0;
	};

	/**
	 * How many LEADING rows of a bundle's member table are the section's own prose — each of the row's first two
	 * cells opens with a heading or body tag and the row carries no other tag (data
	 * section_grouping.bundle_handoff.lead_prose: row_pattern / other_tag_pattern / max_rows).
	 *
	 * @param {Object} block - the table block
	 * @param {Object} cfg - the lead_prose data block
	 * @returns {number} the count of leading prose rows (0 = none)
	 */
	static #leadProseRows(block, cfg) {
		const rows = block?.rows ?? [];
		if (!rows.length) return 0;
		const strip = (s) => String(s ?? "").replace(/🔴|\[\/?RED TEXT\]|\*/g, "");
		const rowRe = new RegExp(cfg.row_pattern ?? "^\\s*\\[\\s*(?:h[1-3]|body)\\s*\\]", "i");
		const otherRe = new RegExp(cfg.other_tag_pattern ?? "\\[(?!\\s*(?:h[1-3]|body)\\s*\\])[^\\]\\n]{1,60}\\]", "i");
		// an untagged red span inside the cell is a reviewer's note; a tag followed by punctuation is not prose
		const noteRe = cfg.red_note_pattern ? new RegExp(cfg.red_note_pattern, "u") : null;
		const textRe = new RegExp(cfg.lead_text_pattern ?? "^\\s*\\[[^\\]]*\\]\\s*[\\p{L}\\p{N}“‘\"'(]", "iu");
		const max = Math.max(1, cfg.max_rows ?? 6);
		let k = 0;
		for (const r of rows) {
			if (!Array.isArray(r) || r.length < 2 || k >= max) break;
			const a = strip(r[0]), bb = strip(r[1]);
			if (!rowRe.test(a) || !rowRe.test(bb) || otherRe.test(a) || otherRe.test(bb)) break;
			if (!textRe.test(a) || !textRe.test(bb)) break;
			if (noteRe && (noteRe.test(String(r[0] ?? "")) || noteRe.test(String(r[1] ?? "")))) break;
			k++;
		}
		return k;
	};

	static #audioImageCfg() {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.audio_image_tag;
		if (!c || c.enabled === false || !c.tag_pattern
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "AUDIOIMGTAG_OFF"])) return null;
		// the hover spellings of the same tag («[AudioHover]», «[Audio Hover Trigger]», «[Interactive] [Audio Hover Image]»)
		// open a unit only when an image part follows within the lookahead (data audio_image_tag.hover_spellings;
		// env AUDIOHOVERTAG_OFF)
		const hs = c.hover_spellings;
		const hover = hs && hs.enabled !== false && hs.tag_pattern
			&& !(typeof process !== "undefined" && process.env && process.env[hs.env ?? "AUDIOHOVERTAG_OFF"])
			? { re: new RegExp(hs.tag_pattern, "i"), ahead: Math.max(1, hs.image_lookahead ?? 2) } : null;
		return {
			re: new RegExp(c.tag_pattern, "i"),
			hover,
			unit: c.unit_template ?? "<div class=\"audioImage\">\n<div id=\"{name}\" class=\"audioImageOption\">\n{img}\n</div>\n</div>",
			cols: c.group_cols ?? {},
		};
	};

	/** The writer's ticked list (data dual_language.tick_list; env REOTICKLIST_OFF), compiled, or null when it is off. */
	static #tickListCfg() {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.tick_list;
		if (!c || c.enabled === false || !c.box_pattern
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOTICKLIST_OFF"])) return null;
		return { re: new RegExp(c.box_pattern, "u"), ticked: new Set(c.ticked ?? ["☑", "☒"]), min: c.min_items ?? 2, maxWords: c.max_words ?? 6 };
	};

	/**
	 * A cell's parts with each ticked-list run rewritten: a run of consecutive tick-box parts (each its own short line) of at
	 * least min_items parts, at least one of them ticked, keeps its ticked parts as «• words» list lines and drops the
	 * unticked ones. A run with every box empty is the learner's checklist and is left alone.
	 * @param {string[]} parts - the cell's parts (TablesAndGrids.cellParts)
	 * @param {object} tl - #tickListCfg()
	 * @returns {string[]} the parts to render
	 */
	static #tickListParts(parts, tl) {
		const hit = parts.map((p) => {
			const m = tl.re.exec(String(p));
			return m && m[2].replace(/\*/g, "").trim().split(/\s+/).length <= tl.maxWords ? { box: m[1], words: m[2].replace(/\*+$/, "").trim() } : null;
		});
		const out = [];
		for (let i = 0; i < parts.length; i++) {
			if (!hit[i]) { out.push(parts[i]); continue; }
			let j = i;
			while (j < parts.length && hit[j]) j++;
			const run = hit.slice(i, j);
			if (run.length >= tl.min && run.some((h) => tl.ticked.has(h.box))) {
				for (const h of run) if (tl.ticked.has(h.box)) out.push(`• ${h.words}`);
			} else out.push(...parts.slice(i, j));
			i = j - 1;
		}
		return out;
	};

	/** The template's tick box before an activity label (data dual_language.tick_label; env REOTICKLABEL_OFF), compiled, or null when it is off. */
	static #tickLabelCfg() {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.tick_label;
		if (!c || c.enabled === false || !c.pattern
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOTICKLABEL_OFF"])) return null;
		return { re: new RegExp(c.pattern, "u") };
	};

	/**
	 * A cell's parts with the tick box taken off each activity label part («**☐ Ngohe 1I:**» → «**Ngohe 1I:**»); a box wrapped in
	 * its own bold markers goes with them. Every other part, and the label's own words, are returned untouched.
	 * @param {string[]} parts - the cell's parts (TablesAndGrids.cellParts)
	 * @param {object} tb - #tickLabelCfg()
	 * @returns {string[]} the parts to render
	 */
	static #tickLabelParts(parts, tb) {
		return parts.map((p) => String(p).replace(tb.re, (m, lead, trail) => (lead && trail ? "" : (lead ?? ""))));
	};

	/**
	 * The carousel typed inside a bilingual cell (data dual_language.carousel_tag; env REOCAROUSEL_OFF), its patterns
	 * compiled, or null when it is off.
	 */
	static #carouselCfg() {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.carousel_tag;
		if (!c || c.enabled === false || !c.tag_pattern
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "REOCAROUSEL_OFF"])) return null;
		return {
			tagRe: new RegExp(c.tag_pattern, "iu"),
			labelRe: c.slide_label_pattern ? new RegExp(c.slide_label_pattern, "iu") : null,
			wordRe: new RegExp(c.word_pattern ?? "^\\*\\*([^*\\[\\]]{1,40})\\*\\*$", "u"),
			leadWordRe: new RegExp(c.lead_word_pattern ?? "^\\*\\*([^*\\[\\]]{1,40})\\*\\*\\s*(?=\\[)", "u"),
			min: c.min_slides ?? 2,
			inPlace: !!c.in_place && c.in_place.enabled !== false
				&& !(typeof process !== "undefined" && process.env && process.env[c.in_place.env ?? "REOCAROUSELPOS_OFF"]),
			open: c.open ?? "<div class=\"row carousel\">\n<div class=\"col-md-12 col-12 viewer\">",
			item: c.item_template ?? "<div class=\"item image\">\n{picture}\n<div class=\"carousel-caption\">\n<p><b>{word}</b></p>\n</div>\n</div>",
			close: c.close ?? "</div>\n</div>",
		};
	};

	/**
	 * The carousel runs of one cell's parts: for each part that is the carousel tag, the slides that follow it — an
	 * optional «Slide N» label, an optional bold word (its own part, or before the image's [Item] tag), the image part,
	 * then its audio part — up to the first part that is not a slide's own. A run with fewer than min_slides complete
	 * slides is not one (its parts render as before).
	 * @param {string[]} parts - the cell's parts (TablesAndGrids.cellParts)
	 * @param {object} cc - #carouselCfg()
	 * @returns {Map<number, {end: number, slides: {word: string|null, img: string, name: string}[]}>} keyed by the tag part's index
	 */
	static #carouselRuns(parts, cc) {
		const out = new Map();
		const strip = (p) => String(p).replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\s+/g, " ").trim();
		const isImg = (p) => /\[\s*(?:item[^\]]*\]\s*\[\s*)?(?:image|photo)\s*\]/i.test(p);
		const isAud = (p) => /\[\s*(?:item[^\]]*\]\s*\[\s*)?audio\s*\]/i.test(p);
		for (let t = 0; t < parts.length; t++) {
			if (!cc.tagRe.test(strip(parts[t]))) continue;
			const slides = [];
			let word = null, img = null, last = t;
			for (let k = t + 1; k < parts.length; k++) {
				const s = strip(parts[k]);
				if (cc.labelRe && cc.labelRe.test(s)) { if (word || img) break; last = k; continue; }
				const w = cc.wordRe.exec(s);
				if (w && !img) { if (word) break; word = w[1].trim(); continue; }
				if (isImg(s) && !isAud(s) && !img) {
					const lw = cc.leadWordRe.exec(s);
					if (lw) { if (word) break; word = lw[1].trim(); }
					img = lw ? s.slice(lw[0].length) : parts[k];
					continue;
				}
				if (isAud(s) && !isImg(s) && img) {
					const name = s.replace(/^[\s\S]*\]/, "").replace(/\*/g, "").trim();
					if (!name) break;
					slides.push({ word, img, name });
					word = null; img = null; last = k;
					continue;
				}
				break;
			}
			if (slides.length >= cc.min) out.set(t, { end: last + 1, slides });
			t = last;
		}
		return out;
	};

	/**
	 * THE CAROUSEL THAT IS THE WHOLE CELL (data dual_language.carousel_tag.whole_cell; env REOCARCELL_OFF): a captured carousel
	 * request whose cell is the carousel tag and its slides and nothing else, built as the cell rule builds it; else null.
	 * @param {string} cell - the raw cell
	 * @param {object} run - the build run
	 * @returns {string|null}
	 */
	static carouselWholeCell(cell, run) {
		const cc = this.#carouselCfg();
		const wc = DataService.Data.EmitTemplates?.elements?.dual_language?.carousel_tag?.whole_cell;
		if (!cc || !wc || wc.enabled === false || (typeof process !== "undefined" && process.env && process.env[wc.env ?? "REOCARCELL_OFF"])) return null;
		const parts = TablesAndGrids.cellParts(cell).map((p) => String(p).replace(/\s*\[LINK:[^\]]*\]/g, "").replace(/__/g, "").replace(/\*{4}/g, "").trim()).filter(Boolean);
		if (!parts.length) return null;
		const cr = this.#carouselRuns(parts, cc).get(0);
		if (!cr || cr.end !== parts.length) return null;
		return this.#carouselHtml(cr, cc, this.#audioImageCfg(), run);
	};

	/** One carousel run as the KB 04A image carousel, each slide's picture the KB 04B audio-image unit (no lazy loading — c83). */
	static #carouselHtml(cr, cc, ai, run) {
		const unit = ai?.unit ?? "<div class=\"audioImage\">\n<div id=\"{name}\" class=\"audioImageOption\">\n{img}\n</div>\n</div>";
		const items = cr.slides.map((sl) => {
			const img = TablesAndGrids.cellImage(sl.img, run).join("\n").replace(/\s+loading="lazy"/g, "");
			const picture = Utils.FillTemplate(unit, { name: Utils.EscapeHtml(sl.name), img });
			return Utils.FillTemplate(cc.item, { picture, word: ListsAndRuns.inlineMarkup(sl.word ?? sl.name) });
		});
		return [cc.open, ...items, cc.close].join("\n");
	};

	/**
	 * Stamps a `reo` or `eng` boolean attribute onto the FIRST (outermost)
	 * tag of an already-rendered HTML element string, so the site's
	 * front-end can tell which language a given element belongs to.
	 *
	 * USAGE: BilingualBuilder.langAttr("<p>Kia ora</p>", "reo") -> "<p reo>Kia ora</p>"
	 *
	 * @param {string} html - a rendered element, e.g. "<p>...</p>"
	 * @param {string} lang - "reo" or "eng"
	 * @returns {string} the same HTML with the language attribute added to its opening tag
	 */
	static langAttr(html, lang) {
		return String(html).replace(/^(\s*<)([a-zA-Z][a-zA-Z0-9]*)(?=[\s>])/, `$1$2 ${lang}`);
	};
}

// Node module export; browsers ignore it.
if (typeof module !== "undefined") module.exports = { BilingualBuilder };
