/**
 * ActivitiesBuilder.js
 * ===========================================================================
 * WHAT THIS FILE DOES:
 * Builds the ACTIVITY BOX — the one container element in the whole output
 * that legitimately spans MULTIPLE writer tags at once. An `[Activity]` tag
 * in the Writers Template opens a box whose members keep flowing in (body
 * text, images, widgets, headings…) until an `[end activity]` tag or some
 * other structural terminator closes it, so — unlike almost everything
 * else this converter emits — an activity box can't be built by looking at
 * one tag in isolation; it needs to track state across a whole run of
 * content. This file is what actually builds that box: its outer wrapper
 * classes, its `number=` id attribute, and whether it gets the
 * `.interactive` CSS class that marks it as a hands-on task rather than a
 * plain read-and-do activity. Three statics, and deliberately ZERO stored
 * fields of its own:
 *
 *   - activityOpen   THE OPENER — called at the moment an `[Activity]` tag
 *         is encountered. Works out the box's modifier classes, decides
 *         whether to force the `.interactive` class on based on which
 *         widget TYPE the activity owns, renumbers a bare-digit activity
 *         id into the human's `{lessonNumber}{letter}` form (env toggle
 *         ACTLETTER_OFF), builds the special "supervisor note" box variant
 *         when a supervisor note immediately follows the opener, and
 *         promotes a standalone activity's first line of text into a real
 *         `<h#>` title heading (env toggle ACTTITLE_OFF).
 *   - activityInteractivePostpass   A DOCUMENT-LEVEL CLEAN-UP PASS that
 *         runs once the whole page's HTML has already been assembled: it
 *         finds any activity box that OWNS a genuinely interactive-task
 *         widget (as opposed to a passive display widget) but somehow
 *         didn't get the `.interactive` class at emit time, and adds it
 *         retroactively (env toggle ACTINT_OFF; data
 *         body_region.activity_interactive_postpass).
 *   - containerModifiers   THE MODIFIER-CLASS RESOLVER shared logic: reads
 *         a tag's leftover, un-recognised text and sorts each word into
 *         either "this is a documented modifier class, apply it" or "this
 *         is an undocumented note, flag it visibly at the box instead of
 *         silently dropping it." Deliberately made PUBLIC (not private) so
 *         the plain callout-box emitter elsewhere in the converter can
 *         reuse the exact same logic instead of duplicating it.
 *
 * WHY SEPARATE FILE:
 * These three methods read DataService.Data (the shared data-driven
 * config, as everywhere) and NONE of the main content-converter's own
 * running state. The one piece of state they DO need — which lesson the
 * current page belongs to, and how many activities have already been
 * numbered within that lesson (so sequential lettering A, B, C… stays
 * correct) — is deliberately kept OUTSIDE this file, as private fields on
 * the main converter (which sets them up once per page), and is simply
 * passed IN to activityOpen as two ordinary trailing arguments. Similarly,
 * the DECISION about whether to even look ahead for a supervisor note, or
 * whether a bilingual-module activity bundle should route through here at
 * all, is made by the calling code before it ever reaches this file — this
 * file only ever BUILDS the box once told to.
 *
 * JARGON, EXPLAINED:
 *   - "activity box"  the bordered container the site renders around a
 *     hands-on task or exercise, built from an `[Activity]` tag.
 *   - "supervisor note"  a short instruction aimed at whoever is
 *     supervising the learner (e.g. a parent), rendered as its own small
 *     panel that can appear attached to an activity box.
 *   - ".interactive"  the CSS class (and matching site icon) that tells the
 *     reader "this activity expects you to actually click/drag/type
 *     something," as opposed to a plain instructional activity.
 * ===========================================================================
 */

class ActivitiesBuilder {
	/** The widget types whose activity box is interactive: the list, and the further task types behind their own toggle.
	 *  Data activity_wrapper.interactive_widget_types, interactive_widget_types_more; env ACTINTMORE_OFF. */
	static InteractiveTypes(tpl) {
		const w = tpl.activity_wrapper ?? {};
		const off = typeof process !== "undefined" && process.env && process.env.ACTINTMORE_OFF;
		return new Set([...(w.interactive_widget_types ?? []), ...(off ? [] : w.interactive_widget_types_more ?? [])]);
	}


	/**
	 * A DOCUMENT-LEVEL "catch the ones we missed" pass for the
	 * `.interactive` class on activity boxes — runs over the WHOLE
	 * assembled page's HTML text, after everything else has already been
	 * emitted.
	 *
	 * WHY THIS EXISTS: activityOpen (below) only knows to add the
	 * `.interactive` class when the activity box's OWN bundle is a widget
	 * of an interactive-task type. But sometimes the writer structures
	 * things so the interactive-task widget is captured as a SEPARATE,
	 * NESTED placeholder INSIDE a plain activity box, rather than being
	 * the activity's own bundle — in that case activityOpen has no way to
	 * know about it at the moment the box opens, and the activity would
	 * otherwise ship without the `.interactive` class even though it truly
	 * contains an interactive task.
	 *
	 * HOW IT WORKS: scans the finished HTML text for every
	 * `<div class="activity…">` that ISN'T already marked `.interactive`,
	 * finds that div's matching closing `</div>` (tracking nesting depth
	 * so it can't get confused by divs inside the activity), and checks
	 * whether anywhere inside that span there's a cv2-interactive
	 * placeholder marker declaring a widget TYPE that's in the data list
	 * activity_wrapper.interactive_widget_types (the same list activityOpen
	 * itself checks against for its own bundle) — a widget can declare
	 * MULTIPLE types at once (e.g. "carousel + modal"), and ANY one of them
	 * matching is enough. When it finds a match, it inserts the word
	 * " interactive" directly into that div's class attribute.
	 *
	 * WHY THIS IS SAFE: the human build's activity boxes are matched on the
	 * box itself, not its CSS class names, so adding this class only moves
	 * the output's visible styling closer to the human build — the page's
	 * structure does not change. Data-flagged
	 * (body_region.activity_interactive_postpass.enabled); env toggle
	 * ACTINT_OFF leaves these activities without the class.
	 *
	 * @param {string} html - the fully assembled page HTML
	 * @returns {string} the same HTML with `.interactive` added to any activity box that needed it
	 */
	/**
	 * THE `dropbox` ACTIVITY MODIFIER.
	 *
	 * A dropbox is NOT its own element: in the human build it is always a MODIFIER
	 * CLASS on an ordinary activity box — `class="activity dropbox"`, `"clickDropContent
	 * activity dropbox"`, `"activity interactive dropbox"`.
	 *
	 * The writer's own `[dropbox]` TAG does NOT predict it, and neither does a hand-off
	 * box typed dropDown: matched box-for-box by the `number=` id against the human's own
	 * page, both are wrong more often than right.
	 *
	 * WHAT DOES predict it is the writer's own BUTTON. The writer types "[3 buttons – film,
	 * camera and microphone] Upload to dropbox" inside the activity, and the human ships
	 * that box as a dropbox; this rule is right about nine times in ten. It does not catch
	 * every human dropbox: many carry no upload button anywhere in this output, most often
	 * because the writer's activity is split into a widget box and a body box, so the
	 * button and the `number=` id land in different divs. A wider test ("the box mentions
	 * dropbox anywhere") is no better than a coin flip, so it is not used.
	 *
	 * Data body_region.activity_dropbox_postpass; env ACTDROPBOX_OFF.
	 */
	static activityDropboxPostpass(html) {
		const tpl = DataService.Data.EmitTemplates;
		const cfg = tpl.body_region?.activity_dropbox_postpass;
		if (!cfg || cfg.enabled === false) return html;
		if (typeof process !== "undefined" && process.env && process.env.ACTDROPBOX_OFF) return html;
		const label = new RegExp(cfg.button_label_pattern ?? "drop\\s?box|upload", "i");
		const token = cfg.class_token ?? "dropbox";
		// Only the green `button` form counts: the orange `buttonD` form is left out on
		// purpose — the BLL convention is a plain activity box around the orange button,
		// so \bbutton\b not matching buttonD is correct. Do not widen it to buttonD.
		const btnRe = new RegExp(cfg.button_pattern ?? '<div class="[^"]*\\bbutton\\b[^"]*"[^>]*>([\\s\\S]*?)</div>', "gi");
		const divEnd = (start) => {
			const re = /<(\/?)div\b/gi; re.lastIndex = start;
			let depth = 0, mm;
			while ((mm = re.exec(html))) { depth += mm[1] ? -1 : 1; if (depth === 0) return re.lastIndex; }
			return html.length;
		};
		const reOpen = /<div class="(activity)(\s[^"]*)?"/g;
		const inserts = [];
		let m;
		while ((m = reOpen.exec(html))) {
			if (new RegExp("(^|\\s)" + token + "(\\s|$)").test(m[2] || "")) continue;   // already marked
			const seg = html.slice(m.index, divEnd(m.index));
			btnRe.lastIndex = 0;
			let hit = false, b;
			while ((b = btnRe.exec(seg))) {
				const txt = String(b[1] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
				if (label.test(txt)) { hit = true; break; }
			}
			if (hit) inserts.push(m.index + 20);      // just past the literal `activity` word
		}
		if (!inserts.length) return html;
		let out = html;
		for (const pos of inserts.sort((a, b) => b - a)) out = out.slice(0, pos) + " " + token + out.slice(pos);
		return out;
	};

	/**
	 * THE ACTIVITY BOX'S TITLE HEADING IS h3 (KB 01F `activity_heading`; the human build
	 * uses h3 in almost every box in every template). A writer's `[H3]` typed after the
	 * `[Activity]` opener takes the body shift (+1 → h4, `[H4]` → h5) and #relevelHeadings
	 * skips activity subtrees (the anchor exclusion), so the in-box title would not
	 * normalise back to the level the first-line title and the opener's embedded
	 * payload are emitted at. This post-pass runs on the assembled body right after
	 * #relevelHeadings: for every activity box open it skips an optional super-content
	 * panel (balanced), and when the box's own `row > col-12` opens with a heading, that
	 * heading's open + close tags are rewritten to the configured level. Nothing else in
	 * the box moves. The reoTranslate family is excluded by data — its boxes are built by
	 * BilingualBuilder under its own rules.
	 * Data: activity_wrapper.title_heading_level   Env toggle: ACTTITLEH3_OFF
	 */
	static activityTitleLevelPostpass(html, run) {
		const cfg = DataService.Data.EmitTemplates.activity_wrapper?.title_heading_level;
		if (!cfg || cfg.enabled === false) return html;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "ACTTITLEH3_OFF"]) return html;
		if (cfg.exclude_body_class_match
			&& new RegExp(cfg.exclude_body_class_match).test(String(run?.resolvedRules?.body_class ?? ""))) return html;
		const lvl = Number(cfg.level ?? 3);
		const openRe = /<div class="activity[^"]*"[^>]*>/g;
		const panelRe = new RegExp('^\\s*<div class="' + String(cfg.skip_panel_class ?? "super-content row").replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '"');
		// The inner row > col-12 is OPTIONAL: the BARE box (a tile-grid panel,
		// activity_wrapper.open_bare) opens straight onto its heading, and the pin must reach it
		// too. A box with the inner row / col matches the same way.
		const titleRe = /^(\s*(?:<div class="row">\s*<div class="col-12">\s*)?)<h([1-6])\b([^>]*)>/;
		const balancedEnd = (s, from) => {   // index just past the </div> closing the <div at `from`
			const re = /<div\b|<\/div>/g; re.lastIndex = from; let depth = 0, m;
			while ((m = re.exec(s))) { depth += m[0] === "<div" ? 1 : -1; if (depth === 0) return m.index + m[0].length; }
			return s.length;
		};
		let out = "", last = 0, m, changed = 0;
		while ((m = openRe.exec(html))) {
			let i = m.index + m[0].length;
			const pm = panelRe.exec(html.slice(i, i + 200));
			if (pm) i = balancedEnd(html, i + pm.index + pm[0].length - pm[0].trimStart().length);
			const tm = titleRe.exec(html.slice(i, i + 400));
			if (!tm || Number(tm[2]) === lvl) continue;
			const openStart = i + tm[1].length;
			const openEnd = i + tm[0].length;
			const closeTag = `</h${tm[2]}>`;
			const c = html.indexOf(closeTag, openEnd);
			if (c < 0) continue;
			out += html.slice(last, openStart) + `<h${lvl}${tm[3]}>` + html.slice(openEnd, c) + `</h${lvl}>`;
			last = c + closeTag.length; changed++;
			openRe.lastIndex = Math.max(openRe.lastIndex, last);
		}
		if (!changed) return html;
		out += html.slice(last);
		if (run) run.AddNote("info", "ActivitiesBuilder", `${changed} activity title heading(s) set to h${lvl} (title_heading_level).`);
		return out;
	};

	static activityInteractivePostpass(html) {
		const tpl = DataService.Data.EmitTemplates;
		const cfg = tpl.body_region?.activity_interactive_postpass;
		if (!cfg || cfg.enabled === false) return html;
		if (typeof process !== "undefined" && process.env && process.env.ACTINT_OFF) return html;
		const types = ActivitiesBuilder.InteractiveTypes(tpl);
		if (!types.size) return html;
		// The placeholder declares its widget type(s) as a fixed-format marker string; a
		// SINGLE activity can own MULTIPLE widget types glued together as
		// "TYPE_A + TYPE_B" (e.g. "carousel + modal" or "unclassified + dropDown"), so
		// capture the WHOLE type list from the marker and check EVERY declared type —
		// not just the first one — against the interactive-task type list.
		const markerRe = /INTERACTIVE \(un-built\) #\d+: ([\w +]+)/g;
		// depth-balanced end (index just past the matching </div>) of the div opened at `start`
		const divEnd = (start) => {
			const re = /<(\/?)div\b/gi; re.lastIndex = start;
			let depth = 0, mm;
			while ((mm = re.exec(html))) {
				depth += mm[1] ? -1 : 1;
				if (depth === 0) return re.lastIndex;
			}
			return html.length;
		};
		// activity-open class = "activity" + optional modifiers; the (\s[^"]*)? after the
		// exact word excludes "activityButton…" (checkAnswer/undo/reset buttons)
		const reOpen = /<div class="(activity)(\s[^"]*)?"/g;
		const inserts = [];
		let m;
		while ((m = reOpen.exec(html))) {
			if (/(^|\s)interactive(\s|$)/.test(m[2] || "")) continue;   // already interactive
			const seg = html.slice(m.index, divEnd(m.index));
			markerRe.lastIndex = 0;
			let owns = false, mk;
			while ((mk = markerRe.exec(seg))) { if (mk[1].split(/\s*\+\s*/).some((t) => types.has(t.trim()))) { owns = true; break; } }
			// the quiet placeholder names its widget type in its hand-off link («…#BLL247-INT-01-02-dragAndDrop»): a box that holds
			// such a placeholder is an interactive task too (activity_interactive_postpass.read_link_types; env ACTINTLINK_OFF)
			if (!owns && cfg.read_link_types !== false && !(typeof process !== "undefined" && process.env && process.env.ACTINTLINK_OFF)) {
				const linkRe = /_interactives\.html#[A-Za-z0-9]+-INT-[\d-]+-([A-Za-z]+)"/g;
				let lk;
				while ((lk = linkRe.exec(seg))) { if (types.has(lk[1])) { owns = true; break; } }
			}
			// a box holding a BUILT task of the named kinds is one too (activity_interactive_postpass.built_types; env ACTINTBUILT_OFF)
			const bt = cfg.built_types;
			if (!owns && bt && bt.enabled !== false && Array.isArray(bt.classes) && !(typeof process !== "undefined" && process.env && process.env[bt.env ?? "ACTINTBUILT_OFF"])) {
				const at = seg.indexOf(">") + 1;
				const rq = bt.radio?.enabled && !(typeof process !== "undefined" && process.env && process.env[bt.radio.env]) ? bt.radio.classes : [];
				const ty = bt.typing?.enabled && !(typeof process !== "undefined" && process.env && process.env[bt.typing.env]) ? bt.typing.classes : [];
				const gm = bt.games?.enabled && !(typeof process !== "undefined" && process.env && process.env[bt.games.env]) ? bt.games.classes : [];
				owns = [...bt.classes, ...rq, ...ty, ...gm].some((c) => new RegExp(`<div class="${c}[\\s"]`).test(seg.slice(at)));
			}
			// insert right after the literal `activity` word so the class reads
			// "activity interactive{mods}" (the human's order): `<div class="`=12 + `activity`=8
			if (owns) inserts.push(m.index + 20);
		}
		if (!inserts.length) return html;
		let out = html;
		for (const pos of inserts.sort((a, b) => b - a)) out = out.slice(0, pos) + " interactive" + out.slice(pos);
		return out;
	};

	/**
	 * Resolves a container-opening tag's MODIFIER CLASSES from whatever
	 * leftover text the writer typed after the tag itself.
	 *
	 * WHY THIS IS NEEDED: a writer can type something like
	 * `[Activity supervisor-required]`, where "supervisor-required" is
	 * extra text beyond the plain `[Activity]` tag. This method decides,
	 * word by word, what to do with that leftover text — a TWO-TIER rule:
	 *   1. a word that matches a DOCUMENTED modifier class (looked up in
	 *      `map`) gets ACTIONED — its CSS class is appended to the box;
	 *   2. any word that ISN'T recognised is collected separately, and — if
	 *      there are enough of them to look like a genuine note rather than
	 *      noise — rendered as a visible flagged note attached to the box,
	 *      instead of being silently thrown away.
	 *
	 * @param {Object} it - the container-opening item, e.g. { parse: { tags: [{ remainder: "supervisor-required" }], primary: { tag: "activity" } } }
	 * @param {Object} map - word -> CSS-class-string lookup for documented modifiers
	 * @param {ConversionRun} run - the current run (needed to emit a flagged note)
	 * @returns {{modifiers: string, flags: string[]}} the resolved modifier CSS classes (as one appended string) and any flagged notes to render
	 */
	/**
	 * THE TITLE TYPED INSIDE AN ACTIVITY TAG. «[Interactive Activity 1A: Drag and Drop. Title: Renewable resources]» — the words after
	 * «Title:» inside the red brackets, with nothing after the closing bracket, are the box's title. Null when the item's own text
	 * is not such a tag. Data activity_wrapper.embedded_interactive_activity.typed_tag_title.inside_tag; env TAGINNERTITLE_OFF.
	 * @param {Object} it - the tag item
	 * @returns {string|null} the title
	 */
	static insideTagTitle(it) {
		const c = DataService.Data.EmitTemplates.activity_wrapper?.embedded_interactive_activity?.typed_tag_title?.inside_tag;
		if (!c || c.enabled === false || !c.pattern) return null;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "TAGINNERTITLE_OFF"]) return null;
		if (String(it?.blackAfter ?? "").trim()) return null;
		const text = String(it?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/\s+/g, " ").trim();
		const m = text.match(new RegExp(c.pattern, "i"));
		const title = m ? String(m[1]).replace(/[*_]+/g, "").trim() : "";
		if (!title || title.split(/\s+/).length > (c.max_words ?? 12)) return null;
		return title;
	};

	static containerModifiers(it, map, run) {
		const remainder = (it.parse.tags.map((t) => t.remainder ?? "").join(" ")).trim();
		let modifiers = "";
		const leftover = [];
		for (const word of remainder.split(/\s+/).filter(Boolean)) {
			const cls = map[word];
			if (typeof cls === "string") modifiers += cls;
			else leftover.push(word);
		}
		const flags = leftover.length >= 2 && !(it?._innerTitleOwner && this.insideTagTitle(it))
			? [NotesAndComments.redFlag(`${it.parse.primary.tag} note: ${this.#asTyped(this.#noteWords(it, leftover, map), it)}`, run, "cs")] : [];
		if (it?._fileNote) flags.push(NotesAndComments.redFlag(it._fileNote, run, "todo"));   // BOXFILEFIRST_OFF: the file the box's tag links
		return { modifiers, flags };
	};

	/**
	 * THE WRITER'S LETTERS IN A TAG'S NOTE. The note's words come from the tag normaliser, which lower-cases them and folds
	 * their macrons, so «[Matching: Te Kahu Farms]» read «matching : te kahu farms» and «Māori» read «maori». Each word is
	 * matched, in order, to the writer's own token in the item's text (the same letters once folded) and that token is used;
	 * a word with no such token is kept as it is. Data red_flag.note_words_case; env NOTECASE_OFF.
	 * @param {string} words - the note's words
	 * @param {object} it - the item the tag came from (its text is the writer's line)
	 * @returns {string} the words with the writer's capitals and macrons
	 */
	static #asTyped(words, it) {
		const c = DataService.Data.EmitTemplates.red_flag?.note_words_case;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "NOTECASE_OFF"])) return words;
		const fold = (x) => String(x).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\u2018\u2019]/g, "'").toLowerCase();
		// a token's letter core: the run from its first to its last letter or digit
		const strip = (x) => (String(x).match(/[\p{L}\p{N}](?:.*[\p{L}\p{N}])?/u) ?? [""])[0];
		const text = String(it?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/[*_]+/g, "");
		const toks = text.split(/[\s\[\]]+/).filter(Boolean);
		let k = 0;
		return String(words).split(/(\s+)/).map((w) => {
			if (!w.trim() || !/[\p{L}]/u.test(w)) return w;
			const f = fold(strip(w));
			if (!f) return w;
			for (let j = k; j < toks.length; j++) {
				const t = strip(toks[j]);
				if (fold(t) === f) { k = j + 1; return w.replace(strip(w), t); }
			}
			return w;
		}).join("");
	};

	/**
	 * THE WRITER'S WORDS OF THE TAG'S OWN BRACKET. The tag normaliser splits a bracket at every alias it finds, so a second
	 * tag's alias inside the writer's sentence («[Alert box centre of page]» — «page»; «[typing quiz - self-marking the
	 * quiz]» — «quiz») was missing from the per-tag remainders and the note read «alert note: centre of». The note's words
	 * are the bracket holding the primary tag's alias, as typed, with that alias and the actioned modifier words removed — when
	 * every leftover word is in it; otherwise the leftover words as before. The modifier classes are untouched.
	 * Data red_flag.note_words_whole; env NOTEWORDS_OFF (= the leftover words alone).
	 * @returns {string} the note's words
	 */
	static #noteWords(it, leftover, map) {
		const plain = leftover.join(" ");
		const c = DataService.Data.EmitTemplates.red_flag?.note_words_whole;
		if (!c || c.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "NOTEWORDS_OFF"])) return plain;
		const tags = it.parse?.tags ?? [];
		const prim = tags.find((t) => t.tag === it.parse?.primary?.tag) ?? tags[0];
		const alias = String(prim?.alias ?? "").trim();
		if (!alias) return plain;
		const esc = (a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const wordRe = (a, g = "") => new RegExp(`(^|[^\\p{L}\\p{N}])${esc(a)}(?=$|[^\\p{L}\\p{N}])`, "iu" + g);
		const aRe = wordRe(alias);
		const text = String(it.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ");
		const all = [...text.matchAll(/\[([^[\]]*)\]?/g)].map((m) => m[1]);
		// THE FOLDED MATCH. The leftover words are folded by the tag normaliser (straight apostrophes, no macrons), so the
		// writer's bracket is folded the same way before the two are compared («someone else’s», «ākonga» no longer fail it),
		// and when the words sit in a bracket of the span other than the primary tag's own («[Activity 1B] [Words in red …
		// Include the answers …]») that bracket is tried next. Data red_flag.note_words_whole.folded_match; env NOTEWORDSFOLD_OFF.
		const fm = c.folded_match;
		const fmOn = !!fm && fm.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[fm.env ?? "NOTEWORDSFOLD_OFF"]);
		const F = fmOn ? (x) => Utils.Fold(String(x)) : (x) => String(x).toLowerCase();
		const first = all.find((b) => aRe.test(b));
		const cands = fmOn ? [first, ...all.filter((b) => !aRe.test(b))].filter((b) => b != null) : (first == null ? [] : [first]);
		// THE WRITER'S REQUEST SENTENCE. A bracket whose primary tag word sits mid-sentence («[Please create a mix and match
		// activity 1 entitled …]», «[Numeracy – put this in an alert box on the right]») is the writer's sentence, not a tag
		// head: the note keeps it whole — the tag word and the modifier words stay — and the words the tag normaliser
		// de-numbers («1C», «1-5», «7.0») are admitted beside the other tags' aliases. Data
		// red_flag.note_words_whole.sentence_words; env NOTEWORDSSENT_OFF.
		const sw = c.sentence_words;
		const swOn = fmOn && !!sw && sw.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[sw.env ?? "NOTEWORDSSENT_OFF"]);
		// only the words a second tag's alias took away come back: every word the bracket adds to the leftover must belong to
		// such an alias found in it (an activity number, a capital, a colon — nothing else changes)
		const words = (s) => F(s).match(/[\p{L}\p{N}]+/gu) ?? [];
		const have = new Set(words(plain));
		for (const br of cands) {
			const at = aRe.exec(br);
			const sentence = swOn && !!at && /[\p{L}\p{N}]/u.test(br.slice(0, at.index + at[1].length));
			let own = sentence ? br : br.replace(aRe, "$1");
			if (!sentence) for (const w of Object.keys(map ?? {})) if (typeof map[w] === "string" && w.trim()) own = own.replace(wordRe(w.trim(), "g"), "$1");
			own = own.replace(/\s+/g, " ").replace(/^[\s:;,.\-–—]+/, "").trim();
			const fold = F(own);
			if (!own || !leftover.every((w) => fold.includes(F(w)))) continue;
			const extra = words(own).filter((w) => !have.has(w));
			if (!extra.length) return plain;
			const aliasWords = new Set(tags.filter((t) => t !== prim || sentence).map((t) => String(t.alias ?? "").trim())
				.filter((a) => a && wordRe(a).test(own)).flatMap(words));
			if (sentence) for (const w of Object.keys(map ?? {})) if (w.trim() && wordRe(w.trim()).test(own)) words(w).forEach((x) => aliasWords.add(x));
			return extra.every((w) => aliasWords.has(w) || (swOn && /\d/.test(w))) ? own : plain;
		}
		return plain;
	};

	/**
	 * Opens the ACTIVITY BOX — the one container in the whole converter
	 * that legitimately spans MULTIPLE tags, since its members keep
	 * flowing in until an `[end activity]` tag or some other structural
	 * terminator closes it. Because of that, this method doesn't just
	 * emit a self-contained fragment and return — it also pushes a marker
	 * onto the caller's open-container `stack` so the rest of the page
	 * emitter knows an activity is currently open and can route further
	 * content into it, until something eventually closes it back off the
	 * stack.
	 *
	 * WHAT IT DOES, IN ORDER:
	 *   1. Resolves modifier classes from the opener's leftover text
	 *      (via containerModifiers, above).
	 *   2. Forces the `.interactive` class on when the caller says this
	 *      activity owns a widget of an interactive-task type (the
	 *      per-type convention this method's caller has already worked
	 *      out — see the class-level file header for the full type list).
	 *   3. Renumbers a bare-digit activity id into the human's
	 *      `{lessonNumber}{positional letter}` form (e.g. "3" on lesson 2
	 *      becomes "2C") — but only when the writer's own id was a BARE
	 *      digit; an id the writer already gave a letter (e.g. "6B") is
	 *      trusted and left untouched, since that can encode the
	 *      activity's true position even when this converter's own
	 *      capture of the surrounding activities is incomplete.
	 *   4. When a supervisor note immediately follows this opener, builds
	 *      the special "super-content" box variant instead of the plain
	 *      one — the note gets its own panel INSIDE the box, ahead of the
	 *      activity's own title/body.
	 *   5. When this is a STANDALONE activity (not one owned by an
	 *      interactive widget bundle) and it carries its own lead-in text,
	 *      promotes that text's first line into a real heading element
	 *      instead of leaving it as plain body text.
	 *
	 * @param {Object} it - the `[Activity]` opener item being processed
	 * @param {Object[]} stack - the page emitter's open-container stack; this method pushes the new activity frame onto it
	 * @param {ConversionRun} run - the current run
	 * @param {boolean} [renderBlack=true] - whether to render this opener's own trailing text here; an interactive-widget-owned activity passes false and lays its own lead out itself
	 * @param {string|null} [idOverride=null] - an explicit id to use instead of the one parsed from the tag (falls back to the tag's own parsed number)
	 * @param {boolean} [forceInteractive=false] - true when the caller has determined this activity owns an interactive-task-type widget, forcing the `.interactive` class on
	 * @param {Object|null} [supervisorNote=null] - a supervisor-note item immediately following this opener, if the caller found one via lookahead
	 * @param {number} [pageLessonNumber] - which lesson the current page belongs to (used for id renumbering)
	 * @param {Object} [lessonLetterMap] - a per-run, per-lesson counter object (e.g. { "2": 3 }) tracking how many activities have already been numbered in each lesson; mutated in place as activities are numbered
	 * @param {boolean} [positionalId=false] - true for a SYNTHETIC standalone-widget box (no writer id at all) — it takes the NEXT positional {lessonNumber}{letter} id, advancing the same lesson counter, exactly the way the human numbers the activity boxes it invents around bare task widgets in sequence with the tagged ones
	 * @returns {string[]} the rendered HTML fragments that open this activity box (its title/lead content, if any, is appended too)
	 */
	static activityOpen(it, stack, run, renderBlack = true, idOverride = null, forceInteractive = false, supervisorNote = null, pageLessonNumber, lessonLetterMap, positionalId = false) {
		const tpl = DataService.Data.EmitTemplates;
		let { modifiers, flags } = this.containerModifiers(it, tpl.activity_wrapper.modifier_classes, run);
		// PER-TYPE .interactive (derivable): an activity that OWNS an interactive
		// widget of a type the human consistently renders as an active TASK carries
		// the .interactive class — the "circle" indicator, vs the plain triangle for
		// display widgets. The widget TYPE is the WT signal (the human build marks
		// dragAndDrop, multiChoiceQuiz, dropQuiz, radioQuiz, wordDrag, reorder,
		// memoryGame, bingo, wordSelect and selfCheck activities .interactive, and
		// mostly leaves flipCard, carousel, accordion, clickDrop and speechBubble
		// activities plain). List is data:
		// activity_wrapper.interactive_widget_types.
		if (forceInteractive && !/(^| )interactive( |$)/.test(modifiers)) {
			modifiers += tpl.activity_wrapper.modifier_classes.interactive;
		}
		const out = [...flags];
		let id = (idOverride ?? it.parse.numbers[0]?.toUpperCase()) ?? null;
		// The human build numbers an activity box as {lessonNumber}{positional letter}
		// — e.g. a lesson's 4 activities become 2A/2B/2C/2D rather than being left as
		// the writer's own bare digits (1/2/3/4) straight out of the Writers Template.
		// Only a BARE-DIGIT id gets renumbered this way; an id the writer already gave
		// a letter of its own is kept as-is (see the note above about why). The
		// lesson-number PREFIX comes from the current page's own lessonNumber (worked
		// out elsewhere, robust to the page/file count not lining up exactly); the
		// LETTER is this activity's own positional order within that lesson. The
		// counter advances for every numbered activity regardless of whether it ends
		// up bare-renumbered or kept as a writer letter, so positions stay correct even
		// when both kinds of id appear side by side in the same lesson. Data
		// activity_wrapper.lesson_letter_number; env toggle ACTLETTER_OFF reverts to
		// always keeping the writer's own bare digit.
		const llRule = tpl.activity_wrapper.lesson_letter_number;
		const llOn = llRule && llRule.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.ACTLETTER_OFF);
		// An opener with NO writer id takes the next positional letter too — the human build
		// numbers every box, and the positional letter is usually the human's own. Same
		// condition as the synthetic box (a known lesson number). Data
		// lesson_letter_number.unnumbered_positional; env ACTUNNUM_OFF.
		const unRule = llRule && llRule.unnumbered_positional;
		const unOn = llOn && unRule && unRule.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[unRule.env || "ACTUNNUM_OFF"]);
		if (llOn && (id || positionalId || unOn) && pageLessonNumber != null) {
			// INTEGER LESSON PREFIX (as in ENGJ403's "1.0" lessons). A
			// page whose lesson number is DOTTED ("1.0" from the new-era writer tags,
			// "5.1" from a harvested "Lesson 5.1:" heading) must still number its
			// activities by the INTEGER lesson — the human ships "1A"/"5D", NEVER
			// "1.0A"/"5.1A" (as in ENGJ403, CEDK501, CEDT501, MXDB301, MXEO301,
			// MXFL302; the separate letter-LESS dotted-id convention, gold
			// number="1.1"/"2.1", is writer-typed ids KEPT verbatim and never enters
			// this renumber). Using the integer as the MAP KEY also lets a lesson split
			// over sub-pages (2.0 → 2.1) CONTINUE its lettering (gold 2A then 2B/2C) —
			// the map's designed behaviour, which distinct dotted keys would defeat.
			// Data activity_wrapper.lesson_letter_number.integer_prefix;
			// env toggle ACTLNINT_OFF keeps the raw dotted prefix/key.
			const intPrefix = llRule.integer_prefix !== false
				&& !(typeof process !== "undefined" && process.env && process.env.ACTLNINT_OFF);
			const ln = intPrefix
				? String(pageLessonNumber).split(".")[0]
				: String(pageLessonNumber);
			const idx = lessonLetterMap[ln] ?? 0;
			lessonLetterMap[ln] = idx + 1;
			// A synthetic standalone-widget box has NO writer id — it takes the
			// next positional letter outright (same bare-digit rule, same 26-letter cap).
			if ((positionalId || unOn) && !id && idx < 26) {
				id = ln + String.fromCharCode(65 + idx);
			}
			// Renumber ONLY a BARE-DIGIT id into {lessonNumber}{positional letter} form
			// (e.g. a lesson's bare [Activity 1/2/3/4] becomes 2A/2B/2C/2D). A writer id
			// that ALREADY carries a letter (whether it was originally written that way,
			// or a letter this converter itself lifted from the end of a longer id
			// elsewhere in the pipeline) is deliberately KEPT rather than renumbered —
			// it can encode the activity's TRUE position even in a page where this
			// converter's own capture of the surrounding activities is incomplete: if
			// only the 2nd and 4th activities out of an original A-D set get captured,
			// keeping their own original "B"/"D" letters still matches the human build,
			// whereas relabelling them positionally as "A"/"B" would mislabel them. The
			// counter still advances for EVERY activity (kept-letter or renumbered
			// alike), so a bare id sitting among kept letters still lands on its correct
			// positional letter (and running past the 26th activity in one lesson simply
			// keeps the writer's own id rather than running out of letters).
			// A DOTTED-lettered writer id ("[Activity 5.1A]") is ALSO
			// renumbered into the integer sequence — the human never keeps the
			// writer's dotted ids (gold MXEO301/MXFL302 re-letter them 5D/5E…
			// continuously across the 5.0/5.1 sub-pages). The letter-LESS dotted
			// gold convention (number="1.1" — the TRR/PNR bilingual family +
			// CEDR203) is a different id shape that never enters this renumber.
			// Same data flag/toggle as integer_prefix above (ACTLNINT_OFF).
			if ((/^\d+$/.test(id) || (intPrefix && /^\d+\.\d+[a-z]$/i.test(id))) && idx < 26) {
				id = ln + String.fromCharCode(65 + idx);
			}
		}
		// When a supervisor note immediately follows this opener, build the human's
		// special "super-content-button" box variant instead of the plain one: the
		// note gets its own panel FIRST, then a fresh row>col is opened for the
		// activity's own title+body content to flow into afterwards. Otherwise, fall
		// back to the standard heading-anchored box open.
		const scCfg = tpl.activity_wrapper.super_content;
		const withNote = supervisorNote && scCfg && scCfg.enabled !== false;
		const numAttr = id ? Utils.FillTemplate(tpl.activity_wrapper.number_attr, { activityId: id }) : "";
		// A tile-grid PANEL anchor (it._tilePanelId, ContentConverter.#cdTilePrepass)
		// takes the BARE box form when tile_grid.panel_no_inner_row is on; the supervisor-note
		// box keeps its own two-child structure regardless.
		const pnrCfg = tpl.interactive_builders?.clickDrop?.tile_grid?.panel_no_inner_row;
		const panelBare = (!!it._tilePanelId && !!pnrCfg && pnrCfg.enabled !== false
			&& !!tpl.activity_wrapper.open_bare
			&& !(typeof process !== "undefined" && process.env && process.env[pnrCfg.env || "CDPANELROW_OFF"]))
			// The activity-table adapter's family (XOTP): every human box holds its content
			// DIRECTLY; the adapter sets run.activityBoxBare from
			// input_shapes.activity_table.adapter.activity_box === "bare" (env ACTTABLEADAPT_OFF).
			|| (!!run?.activityBoxBare && !!tpl.activity_wrapper.open_bare && !!tpl.activity_wrapper.close_bare);
		if (withNote) {
			out.push(`<div class="activity${modifiers}${scCfg.activity_class}"${numAttr}>`);
			out.push(scCfg.panel_open);
			const snDef = tpl.callouts?.by_tag?.["supervisor note"];
			// In a handful of module families the human build strips writer *italic*
			// markup out entirely when it lands INSIDE a supervisor note panel — the
			// panel always ships in plain text there. This is driven by the SAME data
			// setting the ordinary (non-activity) callout-box supervisor-note panel
			// elsewhere in the converter uses: callouts.by_tag.'supervisor
			// note'.strip_italic_subjects (a list of module-code prefixes this applies
			// to); env toggle PANELITALIC_OFF reverts to keeping the italic. A
			// Font-Awesome icon `<i>` is never touched by this stripping (it isn't real
			// text formatting), handled by MenuBuilder.stripTextItalic underneath.
			const stripItal = (snDef?.strip_italic_subjects ?? []).some(
				(s) => (run.moduleCode ?? "").startsWith(s))
				&& !(typeof process !== "undefined" && process.env && process.env.PANELITALIC_OFF);
			const deItal = (seg) => stripItal ? seg.map((h) => MenuBuilder.stripTextItalic(h)) : seg;
			// IN-SPAN PAYLOAD AS CONTENT: sometimes a writer types the supervisor note's
			// ENTIRE text INSIDE the coloured (red) span itself, rather than leaving any
			// plain black text after it for this box to pick up as its body — without
			// special handling that would leave the panel with no content at all, even
			// though the writer clearly did write something. In that situation the human
			// build still shows that in-span text as the panel's own <p> content, so it
			// needs to be recovered here too. (This method has no access to the tag
			// normaliser, so the caller does the original-case text extraction itself
			// and attaches it here as `_payloadText` before calling in.) A payload that
			// was instead recognised as an ordinary writer instruction fragment keeps
			// going through the normal CS-note path rather than this one. Data
			// callouts.by_tag.'supervisor note'.long_payload_as_content; env toggle
			// SUPPAYLOAD_OFF reverts to the content-less panel + flagged-as-empty note.
			const payload = (snDef?.long_payload_as_content
				&& (supervisorNote._payloadText ?? "").trim()
				&& !supervisorNote.parse?.instructionFragment
				&& !(typeof process !== "undefined" && process.env && process.env.SUPPAYLOAD_OFF))
				? supervisorNote._payloadText.trim() : "";
			if (payload) out.push(...deItal(ListsAndRuns.renderBlackText(payload, run, supervisorNote.block?.links)));
			const noteBody = (supervisorNote.blackAfter ?? "").trim();
			if (noteBody) out.push(...deItal(ListsAndRuns.renderBlackText(noteBody, run, supervisorNote.block?.links)));
			out.push(scCfg.panel_close);
			out.push(scCfg.content_open);
		} else if (panelBare) {
			// The tile-grid PANEL holds its content DIRECTLY: the human's
			// `<div class="clickDropContent activity dropbox" number="2A">` opens straight
			// onto its <h3> / <p> / video (as on XDLS902–906 + 909), with no inner
			// row > col-12 inside the panel.
			// Data interactive_builders.clickDrop.tile_grid.panel_no_inner_row; env CDPANELROW_OFF.
			out.push(Utils.FillTemplate(tpl.activity_wrapper.open_bare, { modifiers, numberAttr: numAttr }));
		} else {
			out.push(Utils.FillTemplate(tpl.activity_wrapper.open, { modifiers, numberAttr: numAttr }));
		}
		// titledOpener records whether THIS particular opener carried its own title/lead
		// text right after the tag. An opener with EMPTY trailing text (e.g.
		// "[Activity 2A]" whose title is instead a SEPARATE [H3] heading further down)
		// is the shape the human build continues by treating a LATER bare [Activity]
		// tag as still belonging to the same box (a bare re-emphasis, not a new
		// activity). A TITLED opener (e.g. "[Activity 5C] Extra for Experts", which
		// carries its own text) instead starts a fully self-contained box, so a LATER
		// bare [Activity] tag is treated as a brand-new sibling activity and gets
		// renumbered rather than merged into this one.
		// An opener whose black tail IS its bare activity id (a tile-grid
		// panel anchor, "[Activity] **1A**", tagged _tileTailIsId by the ContentConverter
		// pre-pass): the tail is the NUMBER, not a title and not content. It must not
		// render as an "<h3>1A</h3>" title below — the writer's own following [H2]
		// heading then becomes the box heading under the ordinary title-protection rule
		// (no content in the box yet) instead of closing the box early. titledOpener
		// deliberately STAYS true: the id-tail IS the opener's own identity, so the
		// NEXT bare [Activity] anchor opens a SIBLING box rather than merging in as a
		// re-emphasis (setting it false would collapse a whole page into one box, as on
		// XDLS905).
		// Data: interactive_builders.clickDrop.tile_grid.anchor_id_from_tail
		// Env: CDTILEID_OFF (the pre-pass only sets the flag while this rule is on)
		const tailIsId = it._tileTailIsId === true;
		// A tagged PANEL ANCHOR (either id shape) is always a self-contained sibling:
		// titledOpener=true stops the NEXT bare [Activity] anchor merging into it as a
		// re-emphasis. (XDLS903-7.0: the bracket-numbered "[Activity 7e]" opener has an
		// EMPTY tail, so under the plain rule the writer's following "[Activity] 7F"
		// would merge into box 7E and the sixth panel would vanish; the human build
		// has six separate panels.)
		// The title typed INSIDE the opener's red span (ContentConverter.#embeddedOpenerTitle
		// sets it._embeddedTitle on the plain path): a self-titled box (titledOpener), the title emitted as
		// the <h{level}> below and the WHOLE black tail rendered as content — the words the
		// writer put after the bracket, not a promoted first line. Data
		// activity_wrapper.standalone_title_heading.embedded_free_text; env EMBTITLE_OFF.
		const embTitle = renderBlack && !tailIsId ? String(it._embeddedTitle ?? "").trim() : "";
		stack.push({ tag: "activity", close: panelBare ? tpl.activity_wrapper.close_bare : tpl.activity_wrapper.close, mode: "activity",
			hasContent: false, titledOpener: it._tilePanelId ? true : ((it.blackAfter ?? "").trim().length > 0 || !!embTitle), id,
			idHeading: !!it._idHeading });   // opened by an id-carrying heading (InteractiveScanner.#idHeadingOpeners)
		if (embTitle) {
			const th = tpl.activity_wrapper.standalone_title_heading;
			const lvl = th?.level ?? 3;
			out.push(`<h${lvl}>${ListsAndRuns.inlineMarkup(embTitle)}</h${lvl}>`);
			if ((it.blackAfter ?? "").trim()) out.push(...ListsAndRuns.renderBlackText(it.blackAfter, run, it.block?.links));
			stack[stack.length - 1].hasContent = true;
			return out;
		}
		// renderBlack=false lets the activity-OWNED path lay out the lead itself
		// (first line → <h3> title); the standalone container path keeps true.
		if (renderBlack && !tailIsId && it.blackAfter.trim()) {
			// STANDALONE activity TITLE: for an activity that ISN'T owned by an
			// interactive widget bundle (renderBlack is true here, meaning this method
			// is doing the layout itself instead of deferring to the widget's own lead
			// logic), the FIRST line of the opener's trailing text becomes a real
			// `<h{level}>` title heading, and everything else becomes ordinary body
			// text — matching the house convention the vast majority of standalone
			// activities in the human build follow. Data
			// activity_wrapper.standalone_title_heading; env toggle ACTTITLE_OFF
			// reverts to rendering the whole trailing text as plain paragraphs, with
			// no heading promoted out of it.
			const th = tpl.activity_wrapper.standalone_title_heading;
			const titleOn = th?.enabled
				&& !(typeof process !== "undefined" && process.env && process.env.ACTTITLE_OFF);
			const raw = it.blackAfter.trim();
			const nl = raw.search(/\n/);
			let title = titleOn ? (nl >= 0 ? raw.slice(0, nl) : raw).replace(/\*/g, "").trim() : "";
			// the writer's merge instruction ending the title line («… - copy from PHO1051 …») is a note, not the title
			// (standalone_title_heading.instruction_tail; env ACTTITLETAIL_OFF)
			let tailNote = null;
			const itl = th?.instruction_tail;
			if (title && itl && itl.enabled !== false && itl.pattern
				&& !(typeof process !== "undefined" && process.env && process.env[itl.env ?? "ACTTITLETAIL_OFF"])) {
				const mt = title.match(new RegExp(itl.pattern, "i"));
				const lead = mt ? title.slice(0, mt.index).trim().split(/\s+/).filter(Boolean).length : 0;
				if (mt && mt.index > 0 && lead <= (itl.max_title_words ?? 8)) {
					tailNote = mt[0].replace(/^\s*[-–—]?\s*/, "").replace(/\s+/g, " ").trim();
					title = title.slice(0, mt.index).replace(/[\s\-–—:]+$/, "").trim();
				}
			}
			// A WHOLE SENTENCE TYPED AFTER A STANDALONE ACTIVITY TAG IS NOT ITS TITLE («[Activity embedded] Click the flip-cards below to find out
			// more.»): the box's first paragraph, with the flag that asks the writer for a title, as for a widget-owned box. Data
			// activity_wrapper.sentence_lead.standalone (the line tests of sentence_lead); env SENTLEADSTAND_OFF.
			const _sl = tpl.activity_wrapper.sentence_lead, _sls = _sl?.standalone;
			// the same for an instruction after any activity tag (sentence_lead.standalone.numbered; env SENTLEADNUM_OFF)
			const _sln = _sls?.numbered, sentenceNumbered = !!(titleOn && title && _sln && _sln.enabled !== false && _sl.enabled !== false
				&& !(typeof process !== "undefined" && process.env && process.env[_sln.env ?? "SENTLEADNUM_OFF"])
				&& new RegExp(_sln.tag_pattern ?? "", "i").test(String(it.parse?.folded ?? ""))
				&& title.split(/\s+/).length >= _sln.min_words && new RegExp(_sln.end_pattern, "u").test(title) && !new RegExp(_sln.title_first_pattern, "u").test(title));
			const sentenceTitle = sentenceNumbered || !!(titleOn && title && _sls && _sls.enabled !== false && _sl.enabled !== false
				&& (!_sls.tag_pattern || new RegExp(_sls.tag_pattern, "i").test(String(it.parse?.folded ?? "")))
				&& !(typeof process !== "undefined" && process.env && process.env[_sls.env ?? "SENTLEADSTAND_OFF"])
				&& title.split(/\s+/).length >= (_sl.full_stop?.min_words ?? 5) && new RegExp(_sl.full_stop?.end_pattern ?? "(?<!\\.)\\.[\"”’')]*$", "u").test(title));
			if (sentenceTitle) {
				const fl = NotesAndComments.redFlag(_sl.flag, run);
				if (fl) out.push(fl);
				out.push(...ListsAndRuns.renderBlackText(it.blackAfter, run, it.block?.links));
			} else
			if (titleOn && title) {
				out.push(`<h${th.level}>${ListsAndRuns.inlineMarkup(title)}</h${th.level}>`);
				if (tailNote) { const fl = NotesAndComments.redFlag(tailNote, run, "cs"); if (fl) out.push(fl); }
				const rest = nl >= 0 ? raw.slice(nl + 1).trim() : "";
				if (rest) out.push(...ListsAndRuns.renderBlackText(rest, run, it.block?.links));
			} else {
				out.push(...ListsAndRuns.renderBlackText(it.blackAfter, run, it.block?.links));
			}
			stack[stack.length - 1].hasContent = true;
		}
		return out;
	};
}

// Node export hook; browsers ignore it.
if (typeof module !== "undefined") module.exports = { ActivitiesBuilder };
