/**
 * InteractiveScanner.js
 * ===========================================================================
 * WHAT THIS FILE DOES:
 * Finds every interactive ACTIVITY BLOCK in a page's item stream and
 * bundles it: openers + the interactive tag + all members, ending at the
 * first terminator. The scanner never BUILDS interactives — the bundles feed
 * the builders, the placeholder emitter and the {CODE}_interactives.txt manifest.
 *
 * THE BLOCK MODEL (Interactive_Boundary_Rules.md §1):
 *   [ OPENERS ] → [ INTERACTIVE TAG ] → [ MEMBERS … ] ‖ [ TERMINATOR ]
 * The terminator is NOT consumed — it is the next thing to render normally.
 *
 * DATA THIS FILE READS (no boundary knowledge in code):
 * Interactive_Boundary_ChildTag_Bank.json —
 *   _meta.opener_rule.opener_tags            which tags can precede a block
 *   _meta.member_rule.terminators_absolute    hard stops, always
 *   _meta.member_rule.terminators_conditional h2–h5, per-widget flag
 *   interactives[type].heading_is_terminator  the per-widget flag
 * Tag_Lexicon.json (via TagNormaliser)        which tags are INTERACTIVE
 *
 * SAFE DEFAULTS (also from the bank's rules):
 * - heading_is_terminator === null (unknown widget) → headings TERMINATE
 *   (errs toward more normal conversion — the safer failure mode).
 * - A nested interactive terminates the current block and starts its own;
 *   worst case the nested widget gets its own placeholder, which is safe.
 * ===========================================================================
 */

class InteractiveScanner {

	/**
	 * Scans one page, returning interactive bundles and marking the item
	 * ranges they consumed (so the converter can skip them).
	 *
	 * WHAT A BUNDLE LOOKS LIKE:
	 * {
	 *   index: 3,                    // 1-based, run-wide (set by caller)
	 *   type: "dragAndDrop",         // bank/manifest type
	 *   canonTag: "drag and drop",   // lexicon canonical
	 *   modifier: "autocheck",       // remainder/extra hints ("" if none)
	 *   activityId: "2B" | null,     // captured from the opener
	 *   headingText: "Can you spot a good prompt…",
	 *   openerItems: [...], memberItems: [...],   // raw items (in order)
	 *   tables: [tableBlock…],       // content_data
	 *   instructions: ["please scramble …"],      // → red flags too
	 *   media: [{text,target}…],     // links seen inside the block
	 *   positionContext: "After heading \"What is AI?\"",
	 *   startIndex, endIndex,        // item-range consumed [start, end)
	 *   redFlags: ["…"],             // anything ambiguous, surfaced
	 * }
	 *
	 * @param {Object} page - PageSplitter page (items walked in order)
	 * @param {TagNormaliser} normaliser - for widget-type lookups
	 * @param {ConversionRun} run - tallies + notes
	 * @returns {Object[]} bundles (page-local; caller assigns run indexes)
	 */
	static ScanPage(page, normaliser, run) {
		const bank = DataService.Data.BoundaryBank;
		const openerTags = new Set(bank._meta.opener_rule.opener_tags);
		const absolute = new Set(bank._meta.member_rule.terminators_absolute);
		// GENERAL widget boundary: every registered STANDALONE CALLOUT tag (the keys of
		// Emit_Templates.callouts.by_tag) ALSO hard-terminates widget capture. A callout box such as
		// [side alert]/[alert]/[wananga]/[supervisor note] sitting beside or after a widget is the
		// writer's OWN separate element — never a member of the widget — so #swallowMembers must stop
		// there. DATA-DRIVEN + REUSABLE: because this reads the callouts.by_tag keys directly, any
		// FUTURE tag added to callouts.by_tag automatically becomes a boundary too, with nothing else
		// to update. [Side alert] in particular is its own canonical tag and is NOT listed in
		// terminators_absolute, so without this special case a side alert sitting right next to an
		// activity widget could get swallowed into the widget as if it were part of it. Data
		// callout_tags_terminate; env CALLOUTTERM_OFF reverts to a shorter, hard-coded literal list
		// (alert/important/whakatauki/quote only — missing wananga/supervisor note/side alert and any
		// future callout tag).
		if (bank._meta.member_rule.callout_tags_terminate !== false
			&& !(typeof process !== "undefined" && process.env && process.env.CALLOUTTERM_OFF)) {
			const _byTag = DataService.Data.EmitTemplates?.callouts?.by_tag || {};
			for (const _t of Object.keys(_byTag)) absolute.add(_t);
		}
		const items = page.items;
		const bundles = [];
		InteractiveScanner.#choiceBoxes(items);
		InteractiveScanner.#boxTableOpener(items);   // a one-cell table whose first red run names the box with another word (env CALLOUTOPEN_OFF)
		InteractiveScanner.#redWordBeforeHover(items, normaliser);
		InteractiveScanner.#phraseTriggers(items);

		// BILINGUAL reoMode flag (mirrors the equivalent check in ContentConverter's own setup:
		// dual_language enabled + reoTranslate body_class / mtkFlag / TRR|PNR code prefix). Used by
		// the post-scan activity-number pass below to assign a widget bundle the activity number that
		// lives in an "Activity NX:" table ROW (not an [Activity N] tag).
		const _dlCfg = DataService.Data.EmitTemplates?.elements?.dual_language;
		// The "MTK WRITERS TEMPLATE" house header that many Writers Templates carry at the top is NOT,
		// by itself, a reliable signal that the module is bilingual (see PageSplitter for the full
		// reasoning) — most modules with that header are ordinary single-language modules. So it only
		// counts as a bilingual trigger when data explicitly says use_mtk_flag:true, or the env var
		// MTKREO_OFF=1 is set to turn the more permissive behaviour on.
		const _mtkArm = (!!_dlCfg && _dlCfg.use_mtk_flag === true)
			|| !!(typeof process !== "undefined" && process.env && process.env.MTKREO_OFF);
		const reoMode = !!_dlCfg && _dlCfg.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.REOTRANSLATE_OFF)
			&& (/reoTranslate/i.test(run?.resolvedRules?.body_class || "") || (_mtkArm && !!run?.mtkFlag)
				|| (_dlCfg.code_prefixes || []).some((p) => String(run?.moduleCode || "").toUpperCase().startsWith(String(p).toUpperCase())));

		// THE ID-CARRYING HEADING IS THE ACTIVITY OPENER. The Mathematics MXDI / MXFU family
		// never types `[Activity 1A] Title`: it types `[H3] 1A Spot the place value` and the gold
		// opens `<div class="activity …" number="1A"><h3>Spot the place value</h3>` right there.
		// Re-tag such a heading item IN PLACE as the `[Activity 1A]` opener it is (the
		// normaliser's own parse, the id-stripped title as its tail) so every downstream rule —
		// the owner lookback, the unclassified path, the numbering, ActivitiesBuilder's box —
		// sees exactly a typed opener. Not on bilingual pages (their number is a table row);
		// never beside a typed opener with the same id.
		// Data: BoundaryBank._meta.opener_rule.id_heading_opener   Env: IDHEAD_OFF
		// A merged-item tag line «[Merged Item] 6EOther countries» before the opener of box 6E is that box's title.
		// Data: BoundaryBank._meta.opener_rule.merged_id_title   Env: MERGEDIDTITLE_OFF
		// «[Correct] [Pop-out]» marks an answer and gives its feedback.  Data: opener_rule.answer_pop_out   Env: ANSPOPOUT_OFF
		const _apo = DataService.Data.BoundaryBank?._meta?.opener_rule?.answer_pop_out;
		if (_apo?.enabled && !(typeof process !== "undefined" && process.env && process.env[_apo.env])) for (const x of items) {
			const own = x?.type === "tag" && x.parse?.primary?.tag === "modal" && new RegExp(_apo.tag_pattern, "i").test(String(x.text ?? "")) ? (x.parse.tags ?? []).find((t) => t?.tag === _apo.tag) : null;
			if (own) x.parse.primary = own;
		}
		this.#mergedIdTitles(items, run, page, reoMode);
		this.#idHeadingOpeners(items, normaliser, run, page, reoMode);
		this.#numberedQuizOpeners(items, normaliser, run, page, reoMode);
		// A bracket-less red `Activity 4A` line — the writer coloured the opener but typed no
		// brackets, so it parses as noise with no primary and the box never opens (ENGI102
		// lesson 8; the gold's box 4A) — is the `[Activity 4A]` opener (the bare-lead class). A
		// red span whose ENTIRE folded text is the word + id is re-parsed in place; a longer
		// sentence never matches.
		// Data: BoundaryBank._meta.opener_rule.bare_red_opener   Env: BAREACT_OFF
		this.#bareRedOpeners(items, normaliser, run, page, reoMode);
		// AN ACCORDION ASKED FOR BY COUNT: «[create 3 accordions]» and the next three section titles become the accordion's
		// opener and its numbered panels, re-tagged in place. Data: BoundaryBank._meta.opener_rule.count_led_accordion   Env: ACCCOUNTLED_OFF
		this.#bodyThenHeadingTags(items, normaliser, run);
		this.#requestBeforeHeading(items, normaliser, run);
		this.#wordedDrag(items, normaliser, run);
		this.#boardTiles(items, normaliser, run);
		this.#countLedAccordions(items, normaliser, run);
		// «[Accordion – Tab 3]» is panel 3's tag.  Data: opener_rule.accordion_dash_number   Env: ACCDASHNUM_OFF
		this.#accordionWordNumbers(items, normaliser, run);
		this.#linkNamesWidget(items, normaliser, run);
		this.#clickDropSections(items, normaliser, run);
		this.#placedMedia(items, normaliser, run);
		this.#embeddedSentence(items, normaliser);
		this.#videoSet(items, normaliser, run);
		this.#accordionDashNumbers(items, normaliser, run);
		this.#tableCellAccordions(items, normaliser, run);
		// A quiz typed in a table after an accordion's last panel ends it.  Data: opener_rule.quiz_table_ends_accordion   Env: ACCQUIZEND_OFF
		this.#quizTableEndsAccordion(items, normaliser, run);
		this.#fileAfterName(items, normaliser, run);
		this.#linkedPictures(items, normaliser, run);
		// A character's speech bubble typed between a quiz's tag and its questions stands above the quiz.  Data: opener_rule.character_before_data   Env: CHARLEAD_OFF
		this.#characterBeforeData(items, normaliser, run);
		this.#uploadNoteOnButton(items, normaliser, run);

		// rolling context: the most recent heading/element text, so each
		// bundle can say where it sits ("After heading …") for the manifest
		let lastContext = page.isOverview ? "Top of overview page" : "Top of page";

		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (it.type === "tag" && it.parse.primary?.directive === "ELEMENT") {
				const txt = (it.blackAfter || it.parse.remainders.join(" ")).trim();
				if (txt) lastContext = `After ${it.parse.primary.tag} "${txt.slice(0, 60)}"`;
			}
			// THE LETTERED QUIZ BLOCK WITH NO OPENER: a free black stem, two or more lettered option lines, exactly one «[Correct
			// answer]» mark — a multi-choice question the writer never tagged (WJFUN304 «1. The crew lifted the anchor. / A. Active
			// [Correct answer] / B. Passive»). The run (questions following each other) becomes one multiChoiceQuiz bundle with
			// no opener; the question-block reader builds it. Data interactive_builders.multiChoiceQuiz.question_blocks.free_body_run;
			// env MCQFREERUN_OFF.
			if (it.type === "black" && it.consumedBy === undefined) {
				const _fr = DataService.Data.EmitTemplates?.interactive_builders?.multiChoiceQuiz?.question_blocks?.free_body_run;
				if (_fr && _fr.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env[_fr.env ?? "MCQFREERUN_OFF"])) {
					const end = InteractiveScanner.#freeQuestionRun(items, i, _fr);
					if (end > i) {
						const bundle = {
							type: "multiChoiceQuiz", canonTag: "mcq", modifier: "", activityId: null, headingText: "",
							openerItems: [], memberItems: items.slice(i, end), tables: [], instructions: [], media: [],
							redFlags: bank.interactives.multiChoiceQuiz ? [] : ["Widget type \"multiChoiceQuiz\" has no boundary-bank entry."],
							positionContext: lastContext, startIndex: i, endIndex: end, _freeRun: true,
						};
						for (let k = i; k < end; k++) items[k].consumedBy = bundles.length;
						run?.AddNote?.("info", "InteractiveScanner",
							`multiChoiceQuiz: a lettered question run with no opener — ${bundle.memberItems.filter((m) => m.type === "tag").length} marked question(s) read as one quiz (question_blocks.free_body_run).`);
						bundles.push(bundle);
						i = end - 1;
						continue;
					}
				}
			}
			// THE LOOSE QUESTION RUN (data multiChoiceQuiz.loose_question_run; env LOOSEQUIZ_OFF): questions and their numbered, lettered,
			// circled or bulleted choices, each question with its right answer marked, that no widget tag opened
			if (it.consumedBy === undefined && (it.type === "black" || it.parse?.primary?.tag === "body" || InteractiveScanner.#questionHeading(it))) {
				const run2 = InteractiveScanner.#looseQuestionRun(items, i);
				// the questions stand straight under the quiz box that asks for them: they are its own (loose_question_run.question_headings; env QUIZHEADS_OFF)
				const over = run2 && InteractiveScanner.#questionHeading(it) ? bundles.at(-1) : null;
				if (over && over.endIndex === i && !over.tables?.length && (InteractiveScanner.#questionHeading(null).join_types ?? []).includes(over.type)
					&& !/\bdrag\b/i.test(over.openerItems.concat(over.memberItems).map((m) => String(m?.text ?? "")).join(" ")) && !over.memberItems.some((m) => m?.parse?.primary?.tag === "correct")) {
					for (let k = i; k < run2.end; k++) items[k].consumedBy = bundles.length - 1;
					over.memberItems.push(...items.slice(i, run2.end)); over.endIndex = run2.end;
					i = run2.end - 1;
					continue;
				}
				// the quiz's own box above holds only its title and what to do: they go back to the page (answer_pop_out.join_gap; env ANSPOPOUT_OFF)
				const above = run2?.questions?.some((x) => x.options.some((o) => o.fb)) ? bundles.at(-1) : null;
				if (above?.type === "multiChoiceQuiz" && !above.tables?.length && !above.extraTypes?.length && !above.media?.length && above.endIndex <= i && i - above.endIndex <= (_apo?.join_gap ?? 4)
					&& items.slice(above.endIndex, i).every((x) => x.consumedBy === undefined && !x.block?.rows)) {
					const own = items.filter((x) => x.consumedBy === bundles.length - 1), first = own[0], h = (first?.parse?.tags ?? []).find((t) => /^h[2-5]$/.test(t?.tag ?? ""));
					if (own.length <= 3 && own.slice(1).every((x) => x.type === "black" || x.parse?.primary?.tag === "body") && !own.some((x) => /\[\s*correct/i.test(String(x.text ?? ""))) && (h || !String(first?.blackAfter ?? "").trim())) {
						for (const x of own) x.consumedBy = undefined;
						if (h) first.parse.primary = h; else first.consumedBy = bundles.length - 1;
						bundles.pop();
					}
				}
				if (run2) {
					for (const n of run2.asked) items[n].consumedBy = bundles.length;
					const from = run2.from;
					const bundle = {
						type: "multiChoiceQuiz", canonTag: "mcq", modifier: "", activityId: null, headingText: "",
						openerItems: items.slice(from, i), memberItems: items.slice(i, run2.end), tables: [], instructions: [], media: [],
						redFlags: bank.interactives.multiChoiceQuiz ? [] : ["Widget type \"multiChoiceQuiz\" has no boundary-bank entry."],
						positionContext: lastContext, startIndex: from, endIndex: run2.end, _looseQuiz: run2,
					};
					for (let k = from; k < run2.end; k++) items[k].consumedBy = bundles.length;
					run?.AddNote?.("info", "InteractiveScanner", `multiChoiceQuiz: ${run2.questions.length} question(s) with marked choices and no opener read as one quiz (loose_question_run).`);
					bundles.push(bundle);
					i = run2.end - 1;
					continue;
				}
			}

			// FLIP CARDS TYPED AS A TABLE WITH NO OPENER (flipCard.face_table; env FLIPFACETBL_OFF): two rows whose red first cells read «Front» and «Back»
			if (it.consumedBy === undefined && it.type === "table" && InteractiveScanner.#faceTable(it)) {
				it.consumedBy = bundles.length;
				bundles.push({ type: "flipCard", canonTag: "flip card", modifier: "", activityId: null, headingText: "", openerItems: [],
					memberItems: [it], tables: [it.block], instructions: [], media: [], redFlags: [], positionContext: lastContext,
					startIndex: i, endIndex: i + 1 });
				continue;
			}

			// FLIP CARDS WITH NO OPENER (flipCard.face_run): a second set of «[Front] … [Back] …» lines under its own heading
			if (it.consumedBy === undefined && it.type === "tag") {
				const fr = InteractiveScanner.#faceRun(items, i);
				if (fr) {
					for (let k = i; k < fr.end; k++) items[k].consumedBy = bundles.length;
					bundles.push({ type: "flipCard", canonTag: "flip card", modifier: "", activityId: null, headingText: "", openerItems: [],
						memberItems: items.slice(i, fr.end), tables: [], instructions: [], media: [], redFlags: [], positionContext: lastContext,
						startIndex: i, endIndex: fr.end, _faceRun: fr });
					i = fr.end - 1;
					continue;
				}
			}

			// ---- activity WITHOUT a widget keyword but WITH a data table ---
			// (the BLL phonics pattern — verified on BLL146 Activities
			// 1A/1C/1D: "[Activity N]" + instructions + a TABLE of widget
			// data, with the widget type only described in prose). Such an
			// activity IS a build-task: capture it un-built as an
			// UNCLASSIFIED bundle with a red flag, never as a plain content
			// table. Deferred to the normal path when a real interactive
			// tag appears before the table (its opener-lookback will own
			// this activity item instead).
			if (it.type === "tag" && it.consumedBy === undefined
				&& it.parse.primary?.tag === "activity"
				&& it.parse.primary?.directive === "CONTAINER_OPEN"
				// the dropbox task trigger opens a task box, never a widget read from a table (Tag_Lexicon _meta.dropbox_task_opener)
				&& !it.parse.primary?.dropboxTask) {
				let tableAhead = false;
				for (let j = i + 1; j < items.length; j++) {
					const peek = items[j];
					if (peek.consumedBy !== undefined) break;
					// a table that is a box typed as a table — its first cell opens with a callout tag («[Supervisor button] RHS»,
					// «[Alert RHS]») — is page layout, not widget data: it never makes the activity a build task
					// (interactive_builders.unclassified.callout_table_is_layout; env CALLOUTTABLE_OFF)
					if (peek.type === "table" && InteractiveScanner.#calloutTable(peek)) continue;
					// a one-row one-cell table of the writer's own words only is a box round the text, never widget data
					// (interactive_builders.unclassified.callout_table_is_layout.prose_box; env PROSEBOXTABLE_OFF)
					if (peek.type === "table" && InteractiveScanner.#proseBoxTable(peek)) continue;
					// a bare [journal] mark before the table: a journal task, its table the task's own content
					// (interactive_builders.unclassified.journal_task_window; env BAREACTTAG_OFF)
					if (peek.type === "tag" && InteractiveScanner.#journalTaskMark(peek)) break;
					// a table whose first cell opens with a widget's own tag («[Accordion]») is that widget — the normal path owns it
					if (peek.type === "table" && InteractiveScanner.#calloutTable(peek, "widget_lead_pattern")) break;
					// the same for a picture-and-bubble table: the bubble's own tag opens a later cell of the first row
					if (peek.type === "table" && InteractiveScanner.#widgetCellTable(peek)) break;
					// the reading table over a one-cell activity's sort is never widget data (widget_activity_table.columns_below; env DNDCELLWORDS_OFF)
					if (peek.type === "table" && peek.block?._readingTable) continue;
					// the table of a one-cell activity whose own tag names the interactive (tables.widget_activity_table; env WIDGETACTTABLE_OFF)
					if (peek.type === "table" && peek.block?._widgetActivityTable) break;
					// a table to read, its cells all filled in black, with a widget of its own tag after it («This table shows …», then
					// «[multichoice]»): the lesson's own table (interactive_builders.unclassified.table_to_read; env READWIDGETTABLE_OFF)
					if (peek.type === "table" && InteractiveScanner.#tableToRead(items, i, j, absolute)) continue;
					if (peek.type === "table") { tableAhead = true; break; }
					if (peek.type !== "tag") continue;
					const pp = peek.parse.primary;
					if (!pp) continue;
					// a widget tag under a later section heading is that section's own: the window reads on past it
					// (opener_rule.later_section_widget; env IQDASHLEAD_OFF)
					if (pp.directive === "INTERACTIVE" && InteractiveScanner.#laterSectionWidget(items, i, j)) continue;
					if (pp.directive === "INTERACTIVE") break;        // normal path owns it
					if (pp.tag === "activity" || absolute.has(pp.tag)
						|| pp.directive === "PAGE_BOUNDARY") break;    // window over, no table
				}
				if (tableAhead) {
					const bundle = {
						type: "unclassified", canonTag: "activity",
						modifier: "", headingText: "",
						activityId: it.parse.numbers[0]?.toUpperCase() ?? null,
						openerItems: [], memberItems: [], tables: [],
						instructions: [], media: [],
						redFlags: ["Activity has a data table but NO recognised interactive keyword — widget type must be identified from the captured content."],
						positionContext: lastContext,
						startIndex: i, endIndex: i + 1,
					};
					// THE UNCLASSIFIED ACTIVITY KEEPS ITS TITLE AND LEAD PROSE FREE (KB 01F
					// activity_heading). The gold opens such a box with the <h3> title + the instruction
					// paragraph and the widget follows; collecting the opener as the first member would
					// swallow both into the placeholder box. This is
					// the NORMAL path's activity-owner form applied here: the opener becomes
					// bundle.activityOwner, the items between it and the first TABLE (black runs,
					// ELEMENT tags — [body] / headings / media —, instruction spans) become
					// bundle.activityLeadItems, and the members start at that table. ContentConverter
					// already renders an owned bundle as h3 title + lead prose + the widget box.
					// Data: BoundaryBank._meta.opener_rule.unclassified_activity_lead   Env: UNCLASSLEAD_OFF
					// Scoped to a NUMBERED opener (`[Activity 1A] Title`): the number is what makes the
					// span the box's own opener. An UNNUMBERED `[interactive activity] drag and drop …`
					// span nested inside a numbered box (MXFU201's shape) keeps the member form — its
					// tail is the widget's instruction, not a title, and the outer numbered opener
					// already renders the box, its [h3] title and its lead prose.
					const _ualCfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.unclassified_activity_lead;
					const _ualOn = !!_ualCfg && _ualCfg.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env[_ualCfg.env || "UNCLASSLEAD_OFF"])
						&& (it.parse.numbers?.length > 0);
					if (_ualOn) {
						// The lead may hold ONE heading tag and only as its FIRST item (the `[h3] Title` that
						// follows a bare `[Activity N]`); any later heading ends the lead — the member walk
						// then starts AT that heading and, headings being terminators, captures nothing,
						// the right outcome for a table that belongs to a later section (ENGI303 lesson 6,
						// MXFL203 lesson 8).
						const _ualHeading = (x) => x.type === "tag" && /^(?:h[1-6]|heading|activity heading)$/i.test(String(x.parse?.primary?.tag || ""));
						let j = i + 1;
						while (j < items.length && items[j].consumedBy === undefined && items[j].type !== "table"
							&& (items[j].type === "black" || items[j].type === "assettodo"
								|| (items[j].type === "tag" && (!items[j].parse?.primary || items[j].parse.primary.directive === "ELEMENT")))
							&& !(_ualHeading(items[j]) && j > i + 1)) j++;
						// A lead that OPENS with an h2–h5 heading tag (`[Activity N]` + `[h4] What is the value?`
						// + prose + a type-and-check table — MXFUN01, MXFL203, AGH1008) keeps the member form:
						// the heading terminates the member walk, so the table renders FREE and the heading +
						// prose as ordinary content; owning it would move that table into the hand-off box,
						// away from the human build. The owner form is for the tail-titled / plain-text-titled
						// opener, whose whole activity would otherwise vanish into the capture.
						// THE HEADING-TAG-LED LEAD TAKES THE OWNER FORM. The guard's premise holds only for the
						// tags #swallowMembers actually terminates on (h2–h5): an `[Activity Heading]`,
						// `[Activity heading H3]` or `[Heading]` lead is NOT a terminator, so the member form
						// would swallow title, prose and table whole — for exactly the KB 01F activity_heading
						// tag (ENFUN02 1A, ENGC201 6A, MXFU402 2C; the gold opens with <h3>Title</h3>). With the
						// sub-rule on, only a member_form_tags heading keeps the member form.
						// Data: unclassified_activity_lead.heading_led_owner   Env: UNCLASSHEAD_OFF
						const _hloCfg = _ualCfg.heading_led_owner;
						const _hloOn = !!_hloCfg && _hloCfg.enabled !== false
							&& !(typeof process !== "undefined" && process.env && process.env[_hloCfg.env || "UNCLASSHEAD_OFF"]);
						// THE HEADING-LED NUMBERED OPENER TAKES THE OWNER FORM TOO. The member form kept for an
						// h2–h5-led lead is an EMPTY box: the heading is the walk's first item and headings
						// terminate, so the bundle holds only the opener — the box would stand with its `no
						// content captured` flag alone and the heading / prose / table free AFTER it. The gold's
						// same-numbered box holds that section INSIDE (h3 + widget / prose / table). With
						// empty_walk_owner on, member_form_tags is ignored and the owner form applies to every
						// heading-led lead. Env HEADLEDOWNER_OFF.
						const _ewoCfg = _hloCfg?.empty_walk_owner;
						const _ewoOn = _hloOn && !!_ewoCfg && _ewoCfg.enabled !== false
							&& !(typeof process !== "undefined" && process.env && process.env[_ewoCfg.env || "HEADLEDOWNER_OFF"]);
						const _hloMemberTags = new Set(_ewoOn ? [] : (_hloCfg?.member_form_tags ?? ["h2", "h3", "h4", "h5"]).map((t) => String(t).toLowerCase()));
						const _ualLeadHeads = items.slice(i + 1, j).some((x) => _ualHeading(x)
							&& (!_hloOn || _hloMemberTags.has(String(x.parse?.primary?.tag || "").toLowerCase())));
						if (_ualLeadHeads) {
							this.#collectMember(bundle, it, run);
							bundle.endIndex = this.#swallowMembers(bundle, items, i + 1,
								/* headings terminate the unknown widget: */ true, absolute, run, normaliser);
						} else {
						bundle.activityOwner = it;
						bundle.activityLeadItems = items.slice(i + 1, j);
						bundle._unclassLead = true;   // the converter's lead rendering: only the opener's own tail or a heading tag is the title
						bundle.endIndex = this.#swallowMembers(bundle, items, j,
							/* headings terminate the unknown widget: */ true, absolute, run, normaliser);
						}
					} else {
						// AN UNNUMBERED `[interactive activity] …` NESTS IN THE NUMBERED BOX BEFORE IT. The MXDI /
						// MXFU family opens the activity with an id heading (`[H3] 1A Spot the place value`,
						// re-tagged as `[Activity 1A]` by #idHeadingOpeners), writes its prose and video, and
						// then types the widget as an UNNUMBERED `[interactive activity] drop down …` span with a
						// data table. Made its own bundle (canonTag activity), that span would trip the
						// converter's "a new activity closes the open one" rule, closing the 1A box in front of
						// it and opening a second, sequence-numbered box for the widget: TWO boxes where the gold
						// ships ONE (h3 + prose + video + widget, all inside number="1A"). The same lookback the
						// normal path uses (cross black runs and ELEMENT / opener tags, stop at a consumed item
						// or anything else) finds the numbered opener; when it does, the bundle is OWNED by it
						// (the owner form: opener → activityOwner, the items between → activityLeadItems, this
						// span and its table → members). No numbered opener within reach → the plain
						// own-bundle form. Data: id_heading_opener.unnumbered_nests_in_numbered  Env: IDHEAD_OFF
						const _ihCfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.id_heading_opener;
						const _nestOn = !!_ihCfg && _ihCfg.enabled !== false && _ihCfg.unnumbered_nests_in_numbered !== false
							&& !(typeof process !== "undefined" && process.env && process.env[_ihCfg.env || "IDHEAD_OFF"])
							&& !(it.parse.numbers?.length > 0);
						let _outer = -1;
						if (_nestOn) {
							let s = i - 1;
							while (s >= 0) {
								const prev = items[s];
								if (prev.consumedBy !== undefined) break;
								if (prev.type === "tag" && prev.parse.primary?.tag === "activity"
									&& prev.parse.primary.directive === "CONTAINER_OPEN") {
									// scoped to a box an ID HEADING opened (the family's own convention) — a typed
									// `[Activity N]` + unnumbered `[activity]` pair keeps the two-box form (as the human
									// build of HPFUN101 1A does)
									if (prev.parse.numbers?.length > 0 && prev._idHeading) _outer = s;
									break;
								}
								if (prev.type === "black" || prev.type === "assettodo") { s--; continue; }
								if (prev.type === "tag" && (!prev.parse.primary || openerTags.has(prev.parse.primary?.tag)
									|| prev.parse.primary?.directive === "ELEMENT")) { s--; continue; }
								break;
							}
						}
						// THE REVERSE TRIO: the MXFUN family types `[Activity 2C]` → `[H3] Write the correct
						// number` → `[Activity body] Oops! …` + the widget's table. The NUMBERED opener has no
						// table in its own window (the `[Activity body]` span ends it), so without this rule the
						// bundle opens HERE at the un-numbered span with no owner, the activity wrapper gives it
						// a positional number and the numbered box stands before it holding only the title (the
						// gold ships ONE `number=2C` box with h3 + p + table). The same lookback as the nesting
						// rule above, but for a TYPED numbered opener with NO tail that sits past blanks and at
						// most `max_headings` title headings: it owns the bundle (the owner form), the heading +
						// this span + the prose up to the first table are the lead, the members start at the
						// table. Data Emit_Templates activity_wrapper.mode_opener_merge .reverse_order; env
						// MODEREVERSE_OFF (shared with the converter side of the same rule).
						const _mrCfg = DataService.Data.EmitTemplates?.activity_wrapper?.mode_opener_merge?.reverse_order;
						const _mrOn = !!_mrCfg && _mrCfg.enabled !== false && _outer < 0 && !(it.parse.numbers?.length > 0)
							&& !(typeof process !== "undefined" && process.env && process.env[_mrCfg.env || "MODEREVERSE_OFF"]);
						let _rev = -1;
						if (_mrOn) {
							const _maxH = _mrCfg.max_headings ?? 1; let heads = 0, s = i - 1;
							while (s >= 0) {
								const prev = items[s];
								if (prev.consumedBy !== undefined) break;
								if (prev.type === "black") { if (!(prev.text ?? "").trim()) { s--; continue; } break; }
								if (prev.type !== "tag") break;
								const pp = prev.parse.primary;
								if (pp?.tag === "activity" && pp.directive === "CONTAINER_OPEN") {
									if (prev.parse.numbers?.length > 0 && !(prev.blackAfter ?? "").trim()) _rev = s;
									break;
								}
								if (pp && /^(?:h[1-6]|heading|activity heading)$/i.test(String(pp.tag || "")) && heads < _maxH) { heads++; s--; continue; }
								break;
							}
						}
						if (_rev >= 0) {
							let j = i + 1;
							while (j < items.length && items[j].consumedBy === undefined && items[j].type !== "table"
								// a span with NO primary tag (`[Type and check] Could this please be recreated …`, the
								// writer's instruction) is NOT lead prose — it ends the lead and starts the members, so
								// #swallowMembers keeps it as the widget's instruction (the standard red Writers Note)
								&& (items[j].type === "black" || items[j].type === "assettodo"
									|| (items[j].type === "tag" && items[j].parse?.primary && items[j].parse.primary.directive === "ELEMENT"))) j++;
							bundle.activityOwner = items[_rev];
							bundle.activityLeadItems = items.slice(_rev + 1, j);
							bundle.activityId = items[_rev].parse.numbers[0]?.toUpperCase() ?? null;
							bundle.startIndex = _rev;
							bundle._unclassLead = true;
							bundle._reverseMerge = true;
							run?.AddNote?.("info", "InteractiveScanner", `the un-numbered [activity] span after a numbered opener's title heading joins that opener's box (${bundle.activityId}).`);
							bundle.endIndex = this.#swallowMembers(bundle, items, j,
								/* headings terminate the unknown widget: */ true, absolute, run, normaliser);
						} else if (_outer >= 0) {
							bundle.activityOwner = items[_outer];
							bundle.activityLeadItems = items.slice(_outer + 1, i);
							bundle.activityId = items[_outer].parse.numbers[0]?.toUpperCase() ?? null;
							bundle.startIndex = _outer;
							bundle._nestedInNumbered = true;
							this.#collectMember(bundle, it, run);
							bundle.endIndex = this.#swallowMembers(bundle, items, i + 1,
								/* headings terminate the unknown widget: */ true, absolute, run, normaliser);
						} else {
						// the activity item itself is the first member (its
						// blackAfter carries the activity title/instructions)
						this.#collectMember(bundle, it, run);
						bundle.endIndex = this.#swallowMembers(bundle, items, i + 1,
							/* headings terminate the unknown widget: */ true, absolute, run, normaliser);
						}
					}
					// THE READING TABLE STAYS ON THE PAGE: an activity whose title and lead ask the learner to READ over
					// ONE plain table (no red text, tag or address in a cell; nothing captured after it) is a table of
					// words to read, not a widget's data — the box is declined and the activity renders as ordinary
					// content, exactly as an activity with no table ahead. Data: unclassified_activity_lead.reading_table
					// Env: READTABLE_OFF
					// A ONE-ROW TABLE OF PROSE BESIDE A PICTURE IS THE ACTIVITY'S LAYOUT: the box is declined and the cells render in the
					// activity. Data: unclassified_activity_lead.layout_row   Env: LAYOUTROW_OFF
					if (this.#isLayoutRow(bundle, items, _ualCfg, normaliser)) {
						run?.AddNote?.("info", "InteractiveScanner",
							`[Activity ${bundle.activityId ?? ""}] holds a one-row layout table — its cells shown in the activity, not handed off.`);
					// A ROW OF PICTURES IS NOT A WIDGET'S DATA: the span's first table is one row of picture references, no member is an
					// interactive tag and no word names a widget. Data: unclassified_activity_lead.picture_row   Env: PICTUREROW_OFF
					} else if (this.#isPictureRow(bundle, items, _ualCfg)) {
						run?.AddNote?.("info", "InteractiveScanner",
							`[Activity ${bundle.activityId ?? ""}] holds a row of pictures — shown in the activity, not handed off.`);
					// A TABLE OF TICKS IS ITS OWN QUIZ: the un-named box is given up and the table opens it (member_rule.marked_columns_table.ticks; env ANSWERGRID_OFF)
					} else if ((() => { const t = items.slice(bundle.startIndex, bundle.endIndex).find((x) => x?.type === "table"), z = items.findIndex((x, k) => k > bundle.startIndex && /^(?:activity|end activity|lesson)$/.test(x?.parse?.primary?.tag ?? ""));
						// (not where the next activity is typed inside a table under it: its box would be lost)
						return t && !items.slice(bundle.startIndex, z < 0 ? items.length : z).some((x) => x?.type === "table" && /\[\s*activity\s*\d/i.test(JSON.stringify(x.block?.rows ?? []))) && this.#isTickGrid(t.block); })()) {
						run?.AddNote?.("info", "InteractiveScanner", `[Activity ${bundle.activityId ?? ""}] holds a table of ticks — built as its quiz.`);
						this.#sectionAfter(items, items.findIndex((x, k) => k >= bundle.startIndex && x?.type === "table") + 1);
					} else if (this.#isReadingTable(bundle, items, _ualCfg?.reading_table)) {
						// a word list's first row is a row of words, not column labels (first_row_data)
						const _rtBlock = items[bundle.endIndex - 1].block;
						if (_rtBlock && _ualCfg.reading_table.first_row_data !== false) _rtBlock.firstRowData = true;
						run?.AddNote?.("info", "InteractiveScanner",
							`[Activity ${bundle.activityId ?? ""}] asks the learner to read a plain table — shown as a table, not handed off.`);
					// AN UNTYPED CAPTURED TABLE IS PAGE CONTENT: no word of the span names a widget idea or asks for a build, no
					// cell carries an answer mark, no member is an interactive tag — the activity renders as content (its red
					// lines the Writers Notes), as the human build shows it. Data: unclassified_activity_lead.untyped_table
					// Env: UNTYPEDTABLE_OFF
					} else if (this.#isUntypedContentTable(bundle, items, _ualCfg?.untyped_table, run)) {
						run?.AddNote?.("info", "InteractiveScanner",
							`[Activity ${bundle.activityId ?? ""}] holds a table with no widget named — shown as page content, not handed off.`);
						// the heading that follows the task's table is the lesson's next section, as it was when the table was handed off
						if (bundle._taskTable && items[bundle.endIndex - 1]?.type === "table") this.#sectionAfter(items, bundle.endIndex);
					} else {
					// the lesson's next section after an un-named activity's data (member_rule.page_section_resumes.body_only.unnamed_activity; env PAGEBODY_OFF)
					{
						const _bo = DataService.Data.BoundaryBank?._meta?.member_rule?.page_section_resumes?.body_only;
						if (_bo && _bo.enabled !== false && _bo.unnamed_activity !== false && !(typeof process !== "undefined" && process.env && process.env[_bo.env ?? "PAGEBODY_OFF"]))
							bundle.endIndex = this.#trimPageSection(bundle, bundle.endIndex, items, run);
					}
					for (let k = bundle.startIndex; k < bundle.endIndex; k++) {
						items[k].consumedBy = bundles.length;
					}
					bundles.push(bundle);
					i = bundle.endIndex - 1;
					continue;
					}
				}
			}

			// ---- interactives INSIDE a table row (data pattern 8) ----------
			// Speech bubbles & co. often arrive as "[speech bubble] text ║
			// [image] url" table rows — the invocation lives in a CELL, so
			// the table itself is the whole bundle (verified on OSAH401).
			// the rest of a lesson table that held a table is the lesson's own rows, never a widget (Input_Doc_Rules.nested_tables)
			if (it.type === "table" && it.consumedBy === undefined && !it.block?._oneBox
				&& !(it.block?.continuesTable === true && BilingualBuilder.nestedTablesOn())) {
				// reoMode SAFETY CHECK: a bilingual English|Māori CONTENT table is NOT a widget, even
				// when one of its body cells happens to embed an `[Interactive] [X]` reference (the
				// writer is just mentioning a widget inline, as part of the intro prose). Skip the
				// interactive-in-table capture in that case, so the table unfolds normally via
				// BilingualBuilder's `bilingualTable` instead. Without this check the intro table would be
				// over-captured as a flipCard widget, which would make the activity box wrap the WRONG
				// content and be mis-numbered, and the reo/eng prose would never render. Data
				// dual_language.content_table_guard; env REOTABLE_OFF.
				const _ctgOn = reoMode
					&& !(typeof process !== "undefined" && process.env && process.env.REOTABLE_OFF)
					&& (DataService.Data.EmitTemplates?.elements?.dual_language?.content_table_guard?.enabled !== false);
				// THE PATHWAYS PERSONA TABLE (KB 14A §14.2): a table that reads as the writer's persona cell —
				// «[Audiovisual item N: Whai]» … «[Transcript button]» and the recording's words — is that widget, whatever
				// other word in it the lexicon would take as a widget («[Include the dropdown text below …]») and whether or
				// not the bilingual content-table guard would keep it as content. It is read by the builder's own reader, so
				// it is captured only when it will build. Data interactive_builders.pathwaysPersona; env PERSONA_OFF.
				const personaType = InteractiveBuilder.PathwaysPersonas(it.block)
					? { type: "pathwaysPersona", canonTag: "pathways persona" } : null;
				let cellType = personaType ?? ((_ctgOn && this.#bilingualContentTable(it.block))
					? null
					: this.#interactiveInTable(it.block, normaliser, InteractiveScanner.#tableInteractionCue(items, i)));
				// THE HEADERLESS SECTION TABLE: a bilingual table with no «English ║ Māori» header row but a paired heading
				// first row («[H1] 1.5 ║ [H1] 1.5») is the section's prose; when the widget the cue would make is an in-cell
				// form the cell renderer builds (a carousel typed in the cell, a tick list, a video, a dropbox button) the
				// table stays content and is NOT captured. Data dual_language.content_table_guard.headerless_sections;
				// env REOSECTIONTABLE_OFF.
				if (cellType && !personaType && _ctgOn && InteractiveScanner.#headerlessSectionTable(it.block, cellType.type)) cellType = null;
				if (!personaType && _ctgOn && BilingualBuilder.LearntSectionTable(it.block, cellType?.type)) cellType = null;
				if (cellType?.type === "dropDown" && _ctgOn && InteractiveScanner.#uploadCellTable(it.block)) cellType = null;
				if (cellType && !personaType && _ctgOn && InteractiveScanner.#longLessonTable(it.block)) { cellType = null; it._reoModuleContent = true; InteractiveScanner.#pictureNames(it); }
				// a two-column table headed with a card's front and back is flip cards (member_rule.face_header_table; env FLIPHEADTABLE_OFF)
				if (!cellType && !(_ctgOn && this.#bilingualContentTable(it.block))) {
					const fht = DataService.Data.BoundaryBank?._meta?.member_rule?.face_header_table;
					if (fht && fht.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[fht.env || "FLIPHEADTABLE_OFF"])) {
						const rows = (it.block?.rows ?? []).filter((r) => Array.isArray(r) && r.some((c) => String(c ?? "").trim()));
						const cellOf = (c) => String(c ?? "").replace(/\*\*/g, "").trim();
						const short = (c) => !/\[RED TEXT\]/.test(String(c ?? "")) && cellOf(c).split(/\s+/).length <= (fht.max_header_words ?? 8);
						if (rows.length >= 1 + (fht.min_rows ?? 2) && rows.every((r) => r.length === 2)
							&& short(rows[0][0]) && short(rows[0][1])
							&& new RegExp(fht.front_pattern, "i").test(cellOf(rows[0][0])) && new RegExp(fht.back_pattern, "i").test(cellOf(rows[0][1]))
							&& rows.slice(1).every((r) => cellOf(r[0]) && cellOf(r[1]))) {
							cellType = { type: fht.as_type, canonTag: fht.canon_tag };
							// the header row is the writer's column labels: marked as such (wholly red) so the card builder drops it
							const hi = it.block.rows.indexOf(rows[0]);
							if (hi >= 0) it.block.rows[hi] = rows[0].map((c) => `\u{1f534}[RED TEXT] ${cellOf(c)} [/RED TEXT]\u{1f534}`);
						}
					}
				}
				if (cellType) {
					const bankEntry2 = bank.interactives[cellType.type] ?? null;
					const tableBundle = {
						type: cellType.type, canonTag: cellType.canonTag,
						modifier: "", activityId: null, headingText: "",
						openerItems: [], memberItems: [it], tables: [it.block],
						instructions: [], media: [], redFlags: bankEntry2 ? [] : [
							`Widget type "${cellType.type}" has no boundary-bank entry.`],
						positionContext: lastContext,
						startIndex: i, endIndex: i + 1,
					};
					this.#harvestMedia(tableBundle, it);
					// FLIPCARD [Embedded] DATA-TABLE ABSORB. The [Embedded][Flipcard] DECLARATION table
					// is captured right here (its [Flipcard] invocation lives inside one of its own
					// cells); but its SEPARATE following [Item N] data table carries no invocation of its
					// own, so left alone it would escape this bundle entirely and leak into the page as a
					// raw, unstyled table (a PNR-module shape). Absorb any immediately-following member-tagged
					// data table(s) into THIS
					// same bundle, so the end result is ONE flipCard placeholder (the [Item N]/[Image]
					// data sits inside it as a developer reference, not a visible leak). A following table
					// that carries its OWN invocation, or its own [back] face content, is deliberately
					// LEFT for that separate bundle to claim instead (see the #interactiveInTable guard
					// above). Data member_rule.flipcard_data_table_absorb; env FLIPDATA_OFF.
					const fda = DataService.Data.BoundaryBank?._meta?.member_rule?.flipcard_data_table_absorb;
					if (fda && fda.enabled !== false && cellType.type === (fda.widget_type ?? "flipCard")
						&& !(typeof process !== "undefined" && process.env && process.env.FLIPDATA_OFF)
						&& new RegExp("\\[\\s*" + (fda.trigger_tag ?? "embedded") + "\\b", "i").test(it.block.text ?? "")) {
						const memRe = new RegExp("\\[\\s*(" + (fda.member_tags ?? ["item"]).join("|") + ")\\b", "i");
						let j = i + 1;
						while (j < items.length && items[j].type === "table" && items[j].consumedBy === undefined
							&& !this.#interactiveInTable(items[j].block, normaliser, true)
							&& memRe.test(items[j].block?.text ?? "")) {
							tableBundle.memberItems.push(items[j]);
							tableBundle.tables.push(items[j].block);
							this.#harvestMedia(tableBundle, items[j]);
							items[j].consumedBy = bundles.length;
							tableBundle.endIndex = j + 1;
							j++;
						}
					}
					// THE DECLARATION TABLE'S DATA TABLE. A «Layout Tool: ║ … / Activity Type: ║ [Sketcher …]» declaration takes the
					// table straight after it (the sketcher's background picture, a slide table) when that table names no widget of its
					// own, is not an «English ║ Māori» content table and opens no section. Data member_rule.declaration_data_table_absorb;
					// env DECLDATA_OFF.
					const dda = DataService.Data.BoundaryBank?._meta?.member_rule?.declaration_data_table_absorb;
					if (dda && dda.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[dda.env ?? "DECLDATA_OFF"])
						&& (dda.declaration_patterns ?? []).length
						&& dda.declaration_patterns.every((p) => new RegExp(p, "i").test(it.block.text ?? ""))) {
						let j = tableBundle.endIndex, taken = 0;
						while (taken < (dda.max_tables ?? 1) && j < items.length && items[j].type === "table" && items[j].consumedBy === undefined
							&& !this.#interactiveInTable(items[j].block, normaliser, true)
							&& !this.#bilingualContentTable(items[j].block)
							&& !this.#bilingualSectionOpener(items[j].block)) {
							tableBundle.memberItems.push(items[j]);
							tableBundle.tables.push(items[j].block);
							this.#harvestMedia(tableBundle, items[j]);
							items[j].consumedBy = bundles.length;
							tableBundle.endIndex = j + 1;
							j++; taken++;
						}
					}
					it.consumedBy = bundles.length;
					bundles.push(tableBundle);
					i = tableBundle.endIndex - 1;
					continue;
				}
			}

			// HOVER/ROLLOVER DEFINITION marker whose definition is NOT introduced by the word "trigger"
			// (so the SINGLE-BRACKET inline-trigger handling further below, which keys off that word,
			// never reaches it). Two shapes are handled here:
			//   - COLON self-closed: "[hover: DEF]" / "[hover definition: DEF]" — the definition sits
			//     inside the bracket, after the first colon. Written as "[Hover: …]" this would
			//     otherwise resolve as a plain [body] tag and SPLIT the paragraph in two; written as
			//     "[hover definition: …]" it resolves as an infoTrigger, but the "trigger"-keyed handling
			//     mentioned above still DROPS the definition text.
			//   - MARKER-THEN-DEF: "[hover text] DEF" — the definition follows the closing bracket,
			//     inside the SAME red span (e.g. ENGC101: "**adjectives** [hover text] Describing
			//     words.").
			// Both shapes are woven onto the nearest preceding word as the infoTrigger sentinel (the same
			// mechanism the single-bracket inline trigger uses below), so the paragraph stays in one
			// piece instead of splitting. This must run BEFORE the INTERACTIVE-tag skip a little further
			// down, because the "[Hover: …]" shape resolves to a plain [body] tag and would never reach
			// the standalone-widget path otherwise.
			// Data EmitTemplates.elements.hover_definition_inline; env HOVERDEF_OFF.
			if (it.consumedBy === undefined) InteractiveScanner.#hoverForms(items, i, normaliser);
			if (it.consumedBy === undefined && this.#weaveHoverDefinition(items, i, normaliser)) continue;

			// BARE NUMBERED SERIES OPENER. A widget is opened here only when the item's primary
			// tag is INTERACTIVE. Some writers number the PARTS and never type the whole: "[Tab 1]
			// Subtraction in parts / [Tab 2] Add instead of subtract / [Tab 3] Algorithm" with no
			// [tabs] anywhere. Those parts are SUBTAGs, so nothing would open a bundle and each one
			// would arrive alone under an orphan red flag with its bracket leaking onto the page as
			// literal text. When the series qualifies (see #bareSeriesOpener for the four fences —
			// clean numbered form, real content BETWEEN the panes, no opener already on the page, and
			// for tabs a label on every marker), the FIRST marker acts as the opener: the bundle is
			// created with the partner widget's type and the marker stays in memberItems, so
			// #tabsPanes and the carousel builder read it exactly as they read any other bundle.
			// Data member_rule.bare_series_opener; env TABOPENER_OFF / SLIDEOPENER_OFF.
			const bareSeries = InteractiveScanner.#bareSeriesOpener(items, i);
			if (!bareSeries && (it.type !== "tag" || it.parse.primary?.directive !== "INTERACTIVE")) continue;
			if (it.consumedBy !== undefined) continue;   // already inside a bundle

			// ACCORDION-AS-PHASES SUPPRESSION (registry-gated to specific module families — see
			// #accordionPhaseRow): on a gated page, an accordion-opening invocation never opens a
			// widget bundle at all. Some modules author their content as a single big [Accordion] with
			// numbered [Accordion N] panels, but the finished page actually presents those panels as
			// separate "phases" (a phases nav + one panel per phase), not as a built accordion widget.
			// So here the numbered/bare accordion tags are deliberately left UNCONSUMED, so a later
			// pre-pass in ContentConverter can turn them into phase-boundary markers instead
			// (numbered → a phase break, bare opener → a no-op); a "[link to … accordion menu]"
			// cross-link form is left for that same pre-pass to dissolve into ordinary prose (its
			// blackAfter text is genuine content the finished page keeps as-is).
			// Data fundamentals_panels.phase_text.accordion_delimiter; env FUNPANACC_OFF.
			if (InteractiveScanner.#accordionPhaseForm(it, run)) continue;

			// MTK DROP-DOWN-MENU MARKER SUPPRESSION (the PNR101/102/104
			// bilingual family): the "[Content for DROP DOWN MENU]" opener parses as a
			// "dropdown" INTERACTIVE invocation, but it is a MENU section marker, not a
			// widget — opening a bundle here would swallow the module-menu table into an
			// orange placeholder. On a bilingual (reoTranslate/TRR/PNR) module whose
			// opener is DIRECTLY followed by the menu table (the PNR shape — the
			// paragraph-form TRR203/TRR301 siblings are deliberately untouched), the
			// marker is left unconsumed so ContentConverter's #partitionItems can route
			// that table to the module menu instead.
			// Data: elements.dual_language.dropdown_menu. Env toggle: REODROPMENU_OFF.
			if (InteractiveScanner.#dropdownMenuMarker(items, i, run)) continue;

			// ---- the invocation ------------------------------------------
			// A bare-series opener is a SUBTAG standing in for the whole widget, so
			// the type comes from the data map rather than the marker's own tag. The alias is
			// deliberately NOT passed through: [Slide N]'s alias is "slide", which is not a
			// carousel alias, and letting it reach #resolveWidgetType could pick a variant the
			// writer never asked for.
			const canonTag = bareSeries ? bareSeries.opener_tag : it.parse.primary.tag;
			const type = bareSeries ? bareSeries.widget
				: this.#widgetTypeFor(canonTag, it.parse.primary.alias, normaliser);

			// A MODAL CLOSER NEVER OPENS A BUNDLE. "[Close Modal]" resolves to the SAME `modal`
			// tag as a real invocation (unlike "[modal ends]", which resolves CONTAINER_CLOSE and
			// behaves), so a closer the preceding walk never reached would OPEN ITS OWN BUNDLE — a
			// useless one-marker hand-off box at best (EXPFUN05) and at worst a bundle that swallows
			// the whole FOLLOWING SECTION into a dump (MXFL301/MXFU301). It is the writer's end
			// delimiter: consume it as a no-op. RESIDUE-FENCED: a closer span carrying other words
			// keeps the ordinary behaviour, so a writer instruction riding the bracket is never
			// silently dropped here (such a span, e.g. "(stop at 4:01) [close modal]", is reached
			// MID-WALK and handled by the member-walk rule instead). The lexicon does NOT promote
			// the closer to CONTAINER_CLOSE: EXPFUN04/05's BUILT tile modals absorb 30+ interleaved
			// closers mid-walk, and a directive change would stop their walks at the first one and
			// shatter the builds.
			// Data member_rule.modal_gathering (closer_pattern); env MODCLOSER_OFF.
			{
				const mgO = DataService.Data.BoundaryBank._meta.member_rule.modal_gathering;
				if (mgO && mgO.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env.MODCLOSER_OFF)
					&& (mgO.types ?? ["modal"]).includes(type) && !bareSeries && it.parse?.primary) {
					const foldO = String(it.parse.folded ?? "");
					if (new RegExp(mgO.closer_pattern, "i").test(foldO)
						&& !foldO.replace(new RegExp(mgO.closer_strip_pattern ?? mgO.closer_pattern, "i"), "").replace(/[\[\]\s]+/g, "")) {
						it.type = "black"; it.text = it.blackAfter ?? ""; it.blackAfter = "";
						continue;
					}
				}
			}

			// THE SAME SHAPE FOR THE ACCORDION AND THE CAROUSEL. The lexicon aliases
			// "end accordion" / "end carousel" to CONTAINER_CLOSE, but not the writer's "close" /
			// "finish" spellings, which fall through to the plain INTERACTIVE tag and would OPEN a
			// bundle holding nothing but the closer — an empty hand-off box on a finished page
			// (ENGJ402-6.0 "[Finish carousel]", MXFL301-2.0/-3.0 and MXFU301-8.0 "[close
			// accordion]"). Consume it as a no-op, exactly as the modal rule above does. The
			// modal's reason for keeping the lexicon unchanged does not bite here: for these two
			// families, every bundle that carries a closer alongside other members is left
			// un-built anyway, so no built walk can move. Kept as its OWN data block and toggle so
			// the modal path is untouched by construction.
			// OPEN SITE ONLY (a closer met mid-walk keeps the ordinary behaviour) and BARE
			// OPEN SITE ONLY (a closer met mid-walk keeps the ordinary behaviour) and BARE
			// ONLY (a closer bracket carrying any other word is left alone, so a
			// writer instruction riding it is never silently dropped).
			// Data member_rule.closer_never_opens; env CLOSEROPEN_OFF.
			{
				const cnO = DataService.Data.BoundaryBank._meta.member_rule.closer_never_opens;
				if (cnO && cnO.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env.CLOSEROPEN_OFF)
					&& (cnO.types ?? []).includes(type) && !bareSeries && it.parse?.primary) {
					const foldC = String(it.parse.folded ?? "");
					const reC = new RegExp(cnO.pattern, "i");
					if (reC.test(foldC) && !foldC.replace(reC, "").replace(/[\[\]\s]+/g, "")) {
						it.type = "black"; it.text = it.blackAfter ?? ""; it.blackAfter = "";
						continue;
					}
				}
			}

			// STANDALONE INLINE MARKER (in free body, not inside any open widget): it
			// is NOT a widget — the human renders it inline ON the surrounding text
			// (a [highlight text] highlight, or a [rollover definition] tooltip span).
			// Opened as a widget it would either SWALLOW the following paragraphs
			// (XGF9001, SSFUN07-00) or leave a tiny EMPTY box. The inline annotation is
			// not built here, so the marker literal is dropped and its own-line text is
			// re-exposed as plain free body — the surrounding content converts normally, in place.
			// Both inline_markers and standalone_inline_markers get THIS role; only
			// inline_markers are ALSO absorbed inside an open widget (see #swallowMembers).
			// (Bank policy member_rule.{inline_markers,standalone_inline_markers}.)
			const _mr = DataService.Data.BoundaryBank._meta.member_rule;
			const _isWordSelect = (_mr.inline_markers ?? []).includes(type);
			const _isStandalone = (_mr.standalone_inline_markers ?? []).includes(type);
			// TABLE-QUALIFIED widget: "[Table wordSelect]" / "[Table dragAndDrop]" is a
			// STANDALONE table-data interactive (the human builds a clickable table), NOT an inline
			// highlight marker — the "Table" qualifier on the tag is the writer flagging the data form.
			// So a marker tag that ALSO carries a [table] tag is NOT dissolved inline; it falls through
			// to the normal bundle path and captures its following table (OSAI401-01 Activity 1A's
			// [Table wordSelect] would otherwise render as a RAW, un-wrapped <table>).
			// Data: member_rule.table_qualifier_tags.
			const _tableQual = (_mr.table_qualifier_tags ?? ["table"]);
			const _hasTableQualifier = it.parse.tags.some((t) => _tableQual.includes(t.tag));
			// A WORD SELECT TAG THAT CARRIES THE ACTIVITY'S NUMBER AND NAME IN ITS TAIL is the activity's own widget, not an
			// inline highlight: «[Word Select autocheck] **4a – Which final letters of the numbers wake up?**» followed by the
			// instruction and the writer's marked lines (FRFUN06, CHFUN05 / 06, FRFUN08). The human opens a numbered activity
			// box whose h3 is the name and whose widget holds the marked lines. Dissolved as an inline marker the tag leaves
			// the name a bold paragraph with the lines loose; kept as a bundle it takes the box and the title through the
			// tail-number rule (embedded_interactive_activity.tail_number.any_widget_tag) and its lines go to the hand-off page.
			// Data any_widget_tag.inline_marker_bundle; env WSTAILBUNDLE_OFF.
			let _tailBundle = false;
			if (_isWordSelect && !_hasTableQualifier && !reoMode && it.type === "tag" && it.parse?.primary?.directive === "INTERACTIVE"
				&& !it.parse.tags.some((t) => t.tag === "activity")) {
				const _tbCfg = DataService.Data.EmitTemplates?.activity_wrapper?.embedded_interactive_activity?.tail_number?.any_widget_tag;
				const _tb = _tbCfg?.inline_marker_bundle;
				if (_tb && _tb.enabled !== false && _tbCfg.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env[_tb.env || "WSTAILBUNDLE_OFF"])
					&& (_tb.types ?? []).includes(type)) {
					let _raw = String(it.blackAfter ?? "").replace(/\u{1f534}\[RED TEXT\]\s*\[\s*(?:heading|h[1-6])\s*\]\s*\[\/RED TEXT\]\u{1f534}/giu, " ");
					_raw = _raw.replace(/\u{1f534}\[RED TEXT\]\s*([:.–—-])\s*\[\/RED TEXT\]\u{1f534}/gu, " $1 ");
					const _redAt = _raw.search(/\u{1f534}\[RED TEXT\]/u);
					if (_redAt >= 0) _raw = _raw.slice(0, _redAt);
					const _tl = _raw.replace(/\*+/g, "").replace(/\s+/g, " ").trim();
					const _m = new RegExp(_tbCfg.pattern, "iu").exec(_tl);
					const _t = _m ? String(_m[2] ?? "").replace(/^[:.–—\s-]+/u, "").trim() : "";
					_tailBundle = !!_m && _t.length >= 2 && _t.split(/\s+/).length <= (_tb.max_words ?? 16)
						&& !/^[\[(]/.test(_t) && !/https?:\/\//i.test(_t);
				}
			}
			// A WORD SELECT TAG ALONE ON ITS LINE WITH ITS TABLE NEXT is the widget over that table, not an inline highlight:
			// dissolved, the table (its answers beside the words) rendered on the page. Data member_rule.word_select_before_table;
			// env WSTABLEBUNDLE_OFF.
			const _wsT = _mr.word_select_before_table;
			const _tableNext = !!_wsT && _wsT.enabled !== false && (_wsT.types ?? []).includes(type) && !reoMode
				&& !(typeof process !== "undefined" && process.env && process.env[_wsT.env ?? "WSTABLEBUNDLE_OFF"])
				&& !String(it.blackAfter ?? "").trim() && items[i + 1]?.type === "table";
			// A RUN OF TERM LINES IS A LIST OF HOVER WORDS: «[Info trigger 2] ōrite» on its own line with «The te reo Māori word for
			// equal.» on the next is one hover word; two or more in a row are built as list items, the term the anchor and the next line
			// its hover text. Read as an inline trigger, the marker's number became the previous word's definition and the term was
			// joined onto the previous definition. Data elements.info_trigger_inline.term_line_list; env TRIGTERMLIST_OFF.
			{
				const _tl = DataService.Data.EmitTemplates.elements?.info_trigger_inline?.term_line_list;
				if (_tl && _tl.enabled !== false && it.type === "tag" && it.consumedBy === undefined
					&& !(typeof process !== "undefined" && process.env && process.env[_tl.env ?? "TRIGTERMLIST_OFF"])) {
					const red = (x) => String(x?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\s+/g, " ").trim();
					const mRe = new RegExp(_tl.marker_pattern, "iu");
					const nW = (s) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
					// the term line at k: { term, def, sym, last } or null
					const termAt = (k) => {
						const x = items[k];
						if (!x || x.type !== "tag" || x.consumedBy !== undefined || !mRe.test(red(x))) return null;
						let ba = String(x.blackAfter ?? ""), def = "", sym = "", last = k;
						const nl = ba.indexOf("\n");
						if (nl >= 0) { def = ba.slice(nl + 1).trim(); ba = ba.slice(0, nl); }
						const term = ba.replace(/\*+/g, "").trim();
						if (!term || nW(term) > (_tl.max_term_words ?? 4) || /[.!?:;]$/.test(term) || /[[\]]/.test(term)) return null;
						if (!def) {
							const y = items[k + 1];
							if (y && y.type === "tag" && y.block === x.block && y.consumedBy === undefined && String(y.blackAfter ?? "").includes("\n")) {
								const yb = String(y.blackAfter);
								sym = yb.slice(0, yb.indexOf("\n")).replace(/\*+/g, "").trim();
								def = yb.slice(yb.indexOf("\n") + 1).trim();
								last = k + 1;
								if (sym.length > 3) return null;
							} else if (y && y.type === "black" && y.block !== x.block && y.consumedBy === undefined && !String(y.blackAfter ?? "").trim()) {
								def = String(y.text ?? "").trim();
								last = k + 1;
							}
						}
						if (!def || def.includes("\n") || nW(def) < (_tl.min_def_words ?? 2) || /[[\]\u{1f534}]/u.test(def)
							|| (_tl.def_end_pattern && !new RegExp(_tl.def_end_pattern, "u").test(def))
							|| (_tl.def_label_pattern && new RegExp(_tl.def_label_pattern, "u").test(def))) return null;
						return { term, def, sym, last };
					};
					const here = termAt(i);
					if (here) {
						let run = 1, k = here.last + 1, t;
						while ((t = termAt(k)) && run < (_tl.min_run ?? 2)) { run++; k = t.last + 1; }
						if (run >= (_tl.min_run ?? 2) || items._ttlRunEnd === i) {
							const nxt = termAt(here.last + 1);
							const IT0 = String.fromCharCode(0xE000), IT1 = String.fromCharCode(0xE001), HK0 = String.fromCharCode(0xE005), HK1 = String.fromCharCode(0xE006);
							it.type = "black";
							it.text = (_tl.bullet ?? "• ") + HK0 + here.term + HK1 + IT0 + here.def + IT1 + (here.sym ? " " + here.sym : "");
							it.blackAfter = "";
							it.block = { ...it.block, list: "bullet", listLevel: 0 };
							for (let q = i + 1; q <= here.last; q++) { items[q].type = "black"; items[q].text = ""; items[q].blackAfter = ""; }
							items._ttlRunEnd = nxt ? here.last + 1 : -1;
							i = here.last;
							continue;
						}
					}
				}
			}
			if ((_isWordSelect || _isStandalone) && !_hasTableQualifier && !_tailBundle && !_tableNext) {
				// INFO-TRIGGER (a standalone hover/rollover DEFINITION) authored INLINE as
				// "anchor [hovertrigger: DEFINITION] continuation". The parser splits that into the
				// PRECEDING anchor item, THIS marker (its blackAfter = the DEFINITION), and a "]"
				// CLOSER item (its blackAfter = the rest of the sentence). Re-exposing the DEFINITION as
				// body text would LEAK it, and the closer would render as a SEPARATE <p> (a SPLIT).
				// Instead, re-STITCH: fold the definition onto the anchor as an inline annotation —
				// encoded as a private-use sentinel … that #inlineMarkup turns into a
				// <span class="infoTrigger" info="DEF"> when the anchor is a clear bold/italic run (and
				// drops it to plain text otherwise) — and re-join the continuation, so the whole thing
				// is ONE paragraph. (ENGC201-00 "This **whakatauki** [hovertrigger: Proverb] reinforces…"
				// → one <p> with <span class="infoTrigger" info="Proverb">whakatauki</span> reinforces…)
				if (_isStandalone && !_isWordSelect) {
					// SINGLE-BRACKET inline trigger. "anchor [audio trigger DEF]" / "anchor [hover
					// trigger DEF]" carries the DEFINITION INSIDE its own SELF-CLOSED red span (the
					// bracket opens AND closes within this one marker), so there is NO separate "]"
					// closer item — the split-bracket path further below never fires, and left
					// unhandled the marker would BREAK the paragraph and drop the definition entirely
					// (e.g. "Being an online kaitiaki [audio trigger kai-ti-a-ki] means …" would render
					// as three separate <p> elements instead of one). Detect this self-closed form,
					// recover the DEFINITION in its ORIGINAL letter case from the marker text that
					// follows the word "trigger" (parse.remainders has already been folded to
					// lowercase and mangled, so it can't be used for the info= attribute), encode it
					// using the U+E000…U+E001 sentinel characters directly after the preceding anchor
					// word, and re-join the continuation — producing ONE paragraph that #inlineMarkup
					// later turns into <span class="infoTrigger" info="DEF">anchor</span>. The separate
					// split-bracket acronym form ("[hover trigger DEF" with a separate "]" later) is
					// NOT self-closed, so it is left untouched by this branch.
					// Data: EmitTemplates.elements.info_trigger_inline.enabled; env INFOTRIG_OFF.
					const _itCfg = DataService.Data.EmitTemplates.elements?.info_trigger_inline;
					const _inlineTrigOn = (_itCfg?.enabled !== false)
						&& !(typeof process !== "undefined" && process.env && process.env.INFOTRIG_OFF);
					if (_inlineTrigOn) {
						const rawMarker = String(it.text ?? "")
							.replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim();
						let selfClosed = /\]\s*$/.test(rawMarker);            // bracket closes in THIS marker
						const mTrig = rawMarker.match(/\btrigger\b\s*:?\s*([\s\S]*?)\s*\]\s*$/i);
						let infoInside = mTrig ? mTrig[1].trim() : "";        // original-case definition
						// THE DEFINITION AFTER THE BRACKET, in the same red span: «**Pūrākau** [hover trigger] Māori myths and legends.
						// tell of Pūtoto …» — the bracket closes before the definition, so the marker is not self-closed and the
						// fallback below would drop the red words and break the sentence. A bracket naming the trigger followed by
						// def_after_bracket.min_def_words+ words and no further bracket is the self-closed form with its definition —
						// only mid-paragraph (the word it annotates is the nearest preceding text of the same paragraph); a writer's
						// label before it («definition “…”») is not part of the definition.
						// Data info_trigger_inline.def_after_bracket; env TRIGDEFAFTER_OFF.
						const _da = _itCfg?.def_after_bracket;
						if (!selfClosed && _da && _da.enabled !== false
							&& !(typeof process !== "undefined" && process.env && process.env[_da.env ?? "TRIGDEFAFTER_OFF"])) {
							const mA = rawMarker.match(new RegExp(_da.pattern, "iu"));
							let defA = mA ? mA[1].trim() : "";
							if (defA && _da.label_pattern) defA = defA.replace(new RegExp(_da.label_pattern, "iu"), "").trim();
							const mQ = defA.match(/^[“"‘']\s*([^“”"‘’']+?)\s*[”"’']$/u);
							if (mQ) defA = mQ[1];
							else if (/^[“‘]/u.test(defA) && !/[”’]/u.test(defA)) defA = defA.slice(1).trim();
							let hA = i - 1;
							while (hA >= 0 && !String((items[hA].type === "black" ? items[hA].text : items[hA].blackAfter) ?? "").trim()) hA--;
							const sameBlock = hA >= 0 && items[hA].block === it.block;
							if (defA && sameBlock && defA.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length >= (_da.min_def_words ?? 2)) {
								selfClosed = true; infoInside = defA;
							}
						}
						// An instruction-shaped "def" (e.g. "[Hover trigger over image + captions.
						// Please embed these images and have drop-down boxes…]") is really a writer NOTE
						// to the developer, not an actual definition: skip the weave here so it falls
						// through to the ordinary CS-note handling instead (the finished page strips
						// notes like this). Data elements.hover_weave_hygiene; env HOVERHYG_OFF.
						// THE MARKER THAT NAMES AN EARLIER WORD. A paragraph that opens with «[Hover trigger: Sovereignty]» and goes on
						// «**Sovereignty** meant that …» names the word to hover (it sits in an earlier paragraph: «… all the rights and powers
						// of Sovereignty which …», ANZH205 lesson 5) and gives its definition; the published page hovers that word with the
						// definition and has no such paragraph. Woven onto the named word's nearest earlier place (within max_items_back
						// items); no place found → the ordinary path below. Data info_trigger_inline.name_back; env TRIGNAMEBACK_OFF.
						const _nb = _itCfg?.name_back;
						if (selfClosed && infoInside && _nb && _nb.enabled !== false
							&& !(typeof process !== "undefined" && process.env && process.env[_nb.env ?? "TRIGNAMEBACK_OFF"])) {
							const name = infoInside.replace(/[.,;:]+$/, "").trim();
							const cont = String(it.blackAfter ?? "").trim();
							const plainCont = cont.replace(/\*\*|__|(?<![*\w])\*(?!\*)/g, "").trim();
							let hp = i - 1;
							while (hp >= 0 && !String((items[hp].type === "black" ? items[hp].text : items[hp].blackAfter) ?? "").trim()) hp--;
							const opensBlock = hp < 0 || items[hp].block !== it.block;
							const esc = name.replace(/[.*+?^$\{}()|[\]\\]/g, (c) => "\\" + c);
							if (opensBlock && name && name.split(/\s+/).length <= (_nb.max_name_words ?? 4)
								&& plainCont.toLowerCase().startsWith(name.toLowerCase() + " ")
								&& plainCont.split(/\s+/).length >= (_nb.min_def_words ?? 4)) {
								const wre = new RegExp("(?<![\\p{L}\\p{N}])" + esc + "(?![\\p{L}\\p{N}])", "giu");
								let done = false;
								for (let b = i - 1; b >= 0 && b >= i - (_nb.max_items_back ?? 40) && !done; b--) {
									const cand = items[b];
									if (cand.block === it.block) continue;
									const key = cand.type === "black" ? "text" : "blackAfter";
									const tx = String(cand[key] ?? "");
									if (!tx.trim() || tx.includes(String.fromCharCode(0xE000))) continue;
									const ms = [...tx.matchAll(wre)];
									if (!ms.length) continue;
									const m = ms[ms.length - 1], at = m.index + m[0].length;
									cand[key] = tx.slice(0, at) + String.fromCharCode(0xE000) + plainCont + String.fromCharCode(0xE001) + tx.slice(at);
									done = true;
								}
								if (done) { it.type = "black"; it.text = ""; it.blackAfter = ""; continue; }
							}
						}
						if (selfClosed && infoInside && !InteractiveScanner.#hoverDefIsInstruction(infoInside)) {
							const IT0 = String.fromCharCode(0xE000), IT1 = String.fromCharCode(0xE001);
							const sentinel = IT0 + infoInside + IT1;
							const continuation = String(it.blackAfter ?? "").trim();
							// THE WORD TYPED IN RED WITH ITS TRIGGER: «prompts about the ‹kaupapa [Hover trigger: topics]› you want to hear» — the
							// red words before the bracket are the hovered words, and stand in the sentence. A label («[H3]») is no word.
							// Data info_trigger_inline.own_word; env TRIGOWNWORD_OFF.
							const _ow = _itCfg?.own_word;
							if (_ow?.enabled && !(typeof process !== "undefined" && process.env && process.env[_ow.env])) {
								const word = rawMarker.slice(0, Math.max(0, rawMarker.lastIndexOf("["))).trim();
								if (/\p{L}/u.test(word) && !/[[\]]/.test(word) && word.split(/\s+/).length <= (_ow.max_words ?? 6)) {
									const mine = String.fromCharCode(0xE005) + word + String.fromCharCode(0xE006) + sentinel
										+ (continuation ? (/^[.,;:!?)’”]/.test(continuation) ? "" : " ") + continuation : "");
									let p = i - 1;
									while (p >= 0 && !String((items[p].type === "black" ? items[p].text : items[p].blackAfter) ?? "").trim()) p--;
									const key = p >= 0 && items[p].block === it.block ? (items[p].type === "black" ? "text" : "blackAfter") : null;
									it.type = "black"; it.blackAfter = "";
									if (key) {
										const t = String(items[p][key]).replace(/[ \t]+$/, "");
										items[p][key] = t + (/[\n(“‘]$/.test(t) ? "" : " ") + mine; it.text = "";
									} else it.text = mine;
									continue;
								}
							}
							// anchor host = nearest PRECEDING item that still carries text — skip
							// already-consumed empties so back-to-back triggers (kaitiaki THEN taonga in
							// one sentence) each anchor on their own word, not on a hollow sibling.
							// A candidate whose trailing text is a bare URL can never host the sentinel —
							// the URL-detection machinery reads straight through the private-use
							// characters used to encode it, corrupting the link. When only media is
							// adjacent like this there is no usable word to anchor the definition to, so
							// fall through to the no-host case below instead.
							let h = i - 1, host = null;
							while (h >= 0) {
								const cand = items[h];
								const ctext = cand.type === "black" ? cand.text : cand.blackAfter;
								if (String(ctext ?? "").trim()) {
									if (InteractiveScanner.#urlTailHost(ctext)) { host = null; break; }
									host = cand; break;
								}
								h--;
							}
							if (host && host.type === "black") {
								InteractiveScanner.#markHighlightAnchor(host, "text");   // the writer's highlighted phrase is the anchor
								host.text = String(host.text ?? "").replace(/\s+$/, "") + sentinel
									+ (continuation ? ` ${continuation}` : "");
								it.type = "black"; it.text = ""; it.blackAfter = ""; continue;
							} else if (host) {
								InteractiveScanner.#markHighlightAnchor(host, "blackAfter");
								host.blackAfter = String(host.blackAfter ?? "").replace(/\s+$/, "") + sentinel
									+ (continuation ? ` ${continuation}` : "");
								it.type = "black"; it.text = ""; it.blackAfter = ""; continue;
							}
							// no usable anchor host → keep the continuation (no word to annotate)
							it.type = "black"; it.text = continuation; it.blackAfter = ""; continue;
						}
							// A BARE trigger («[hover trigger]», no words of its own) whose definition is the NEXT red span(s) of the
							// paragraph: «**Geosphere** [hover trigger] ‹The solid parts of the Earth …› is the most obvious …».
							// Data info_trigger_inline.def_next_red; env TRIGDEFNEXT_OFF.
							const _dn = _itCfg?.def_next_red;
							if (_dn && _dn.enabled !== false && selfClosed && !infoInside && !String(it.blackAfter ?? "").trim()
								&& !(typeof process !== "undefined" && process.env && process.env[_dn.env ?? "TRIGDEFNEXT_OFF"])) {
								const redOf = (x) => String(x?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\s+/g, " ").trim();
								const spans = [];
								for (let k = i + 1; k < items.length && spans.length < (_dn.max_spans ?? 3); k++) {
									const x = items[k];
									if (!x || x.type !== "tag" || x.parse?.primary || x.consumedBy !== undefined || x.block !== it.block) break;
									const tx = redOf(x);
									if (!tx || /[[\]]/.test(tx)) break;
									spans.push(x);
									if (String(x.blackAfter ?? "").trim()) break;   // the sentence resumes after this span
								}
								const defN = spans.map(redOf).join(" ").replace(/\s+([,.;:!?])/g, "$1").trim();
								if (spans.length && defN.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length >= (_dn.min_def_words ?? 2)
									&& !InteractiveScanner.#hoverDefIsInstruction(defN)) {
									const IT0 = String.fromCharCode(0xE000), IT1 = String.fromCharCode(0xE001);
									const contN = String(spans[spans.length - 1].blackAfter ?? "").trim();
									let h = i - 1, hostN = null;
									while (h >= 0) {
										const cand = items[h];
										const ctext = cand.type === "black" ? cand.text : cand.blackAfter;
										if (String(ctext ?? "").trim()) { if (cand.block === it.block && !InteractiveScanner.#urlTailHost(ctext)) hostN = cand; break; }
										h--;
									}
									if (hostN) {
										const key = hostN.type === "black" ? "text" : "blackAfter";
										InteractiveScanner.#markHighlightAnchor(hostN, key);   // the writer's highlighted phrase is the anchor
										hostN[key] =String(hostN[key] ?? "").replace(/\s+$/, "") + IT0 + defN + IT1
											+ (contN ? (/^[,.;:!?)]/.test(contN) ? "" : " ") + contN : "");
										it.type = "black"; it.text = ""; it.blackAfter = "";
										for (const x of spans) { x.type = "black"; x.text = ""; x.blackAfter = ""; }
										continue;
									}
								}
							}
					}
					const nx = items[i + 1];
					// A CLOSER THAT CARRIES THE NEXT TAG («] [audiovisual item 10]», BLL271 / BLL272) closes the definition too: its
					// «]» is consumed and the tag stays its own item (the sentence's continuation joins the anchor's paragraph).
					// Data info_trigger_inline.closer_with_tag; env TRIGCLOSERTAG_OFF.
					const _ct = _itCfg?.closer_with_tag;
					const closerTag = !!_ct && _ct.enabled !== false && !!_ct.pattern && nx && nx.type === "tag" && !!nx.parse?.primary
						&& new RegExp(_ct.pattern, "u").test(String(nx.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim())
						&& !(typeof process !== "undefined" && process.env && process.env[_ct.env ?? "TRIGCLOSERTAG_OFF"]);
					const hasCloser = nx && nx.type === "tag" && (!nx.parse?.primary || closerTag) && /^\s*\]/.test(nx.text ?? "");
					if (hasCloser) {
						const def = String(it.blackAfter ?? "").replace(/^[\s:]+/, "").trim();
						const continuation = String(nx.blackAfter ?? "").trim();
						// SOME writers put the ANCHOR term INSIDE the marker bracket, before the sub-tag:
						// "become [obsolete [rollover definition: no longer in use] ]" (SSFUN07) — here the
						// marker's own text is "obsolete [rollover definition:". Recover that leading term
						// (the part before the first "[") so it is neither LOST nor mis-anchored on the
						// preceding word; it becomes the wrapped anchor. ENGC201's "[hovertrigger:" has no
						// leading term → "" → the anchor stays the preceding black word (structure 1).
						const inMarkerAnchor = String(it.text ?? "")
							.replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "")
							.split("[")[0].trim();
						if (closerTag) { nx.text = String(nx.text ?? "").replace(/^\s*\]\s*/, ""); nx.blackAfter = ""; nx._closerTag = true; }   // a later trigger skips it as a host
						else { nx.type = "black"; nx.text = ""; nx.blackAfter = ""; }   // consume the "]" closer
						const tail = (def ? `${def}` : "") + (continuation ? ` ${continuation}` : "");
						let host = items[i - 1];
						// Back-to-back split triggers (`[HInfo trigger: ] def ] , what [HInfo trigger: ] def ] , where`,
						// BLL243): items[i-1] is the "]" closer the previous trigger just emptied, so hosting the sentinel there would
						// start a bare line — the definition dropped and the sentence broken into `<p> , where</p>` paragraphs. The
						// nearest preceding item of the same paragraph that still carries text hosts it (the self-closed branch's own
						// rule). Data info_trigger_inline.closer_host_skip_empty; env TRIGHOST_OFF.
						if (_itCfg?.closer_host_skip_empty !== false && host && ((host.type === "black" && !String(host.text ?? "").trim()) || (host._closerTag && !String(host.blackAfter ?? "").trim()))
							&& !(typeof process !== "undefined" && process.env && process.env.TRIGHOST_OFF)) {
							for (let h = i - 2; h >= 0; h--) {
								const cand = items[h];
								const ctext = cand.type === "black" ? cand.text : cand.blackAfter;
								if (!String(ctext ?? "").trim()) continue;
								if (!InteractiveScanner.#urlTailHost(ctext) && cand.block === it.block) host = cand;
								break;
							}
						}
						const anchorPrefix = inMarkerAnchor ? ` ${inMarkerAnchor}` : "";   // recovered in-marker term sits right before the sentinel
						if (host && !inMarkerAnchor) InteractiveScanner.#markHighlightAnchor(host, host.type === "black" ? "text" : "blackAfter");   // the writer's highlighted phrase is the anchor
						if (host && host.type === "black") {
							host.text = String(host.text ?? "").replace(/\s+$/, "") + anchorPrefix + tail;
							it.type = "black"; it.text = ""; it.blackAfter = "";
						} else if (host && host.type === "tag") {
							host.blackAfter = String(host.blackAfter ?? "").replace(/\s+$/, "") + anchorPrefix + tail;
							it.type = "black"; it.text = ""; it.blackAfter = "";
						} else {
							// no usable anchor host — keep the continuation (drop the definition: no anchor)
							it.type = "black"; it.text = continuation; it.blackAfter = "";
						}
						continue;
					}
					// no "]" closer → a BARE standalone marker: fall back to the safe default (re-expose
					// its own text as free body so it cannot swallow the rest of the page).
					it.type = "black"; it.text = it.blackAfter ?? ""; it.blackAfter = ""; continue;
				}
				// wordSelect/highlight: the text after the marker IS body content — keep it (unchanged).
				it.type = "black";
				it.text = it.blackAfter ?? "";
				it.blackAfter = "";
				continue;
			}

			const bankEntry = bank.interactives[type] ?? null;
			// null/missing flag → unknown widget → headings terminate (safe)
			let headingTerminates = bankEntry ? bankEntry.heading_is_terminator !== false : true;
			// A carousel/slideshow's slide TITLES are [H#] headings that live INSIDE the widget; if
			// left at the boundary bank's default of heading_is_terminator:true, capture would stop
			// dead at the first slide title — no carousel would ever get built, and every slide would
			// be orphaned as separate content instead. Force false for these slideshow types
			// specifically, so slide titles are captured as part of the widget; the LONE
			// SECTION-BREAK HEADING rule further below still correctly bounds a REAL section heading
			// that comes after the whole carousel. Data member_rule.slideshow_heading_internal;
			// env CARSLIDE_OFF.
			if ((bank._meta.member_rule.slideshow_heading_internal ?? []).includes(type)
				&& !(typeof process !== "undefined" && process.env && process.env.CARSLIDE_OFF)) {
				headingTerminates = false;
			}

			const bundle = {
				type, canonTag,
				// pre-fold widget VARIANT (e.g. rotateBanner before it folds to carousel) so a
				// shared parent builder can branch on the sub-form the writer used.
				variant: bareSeries ? bareSeries.widget
					: this.#resolveWidgetType(canonTag, it.parse.primary?.alias, normaliser),
				// an INFERRED opener; see the fence in #swallowMembers
				_bareSeries: bareSeries ? bareSeries.family : undefined,
				_bareRideLevel: bareSeries?.rideLevel ?? undefined, _bareLastIdx: bareSeries?.lastIndex ?? undefined,
				modifier: this.#modifierFor(it),
				activityId: null, headingText: "",
				openerItems: [], memberItems: [], tables: [],
				instructions: [], media: [], redFlags: [],
				positionContext: lastContext,
				startIndex: i, endIndex: i + 1,
			};
			// The nearest non-blank item ABOVE the opener — the multiChoiceQuiz builder reads it for its
			// D2L-quiz guard (TEFUN01: `[Button] Go to quiz` right above `[Quiz]` — those questions are the D2L quiz's)
			{
				let k = i - 1;
				while (k >= 0 && items[k] && items[k].type === "black" && !String(items[k].text || "").trim()) k--;
				const pv = k >= 0 ? items[k] : null;
				bundle.prevItemText = pv ? `${pv.text || ""} ${pv.blackAfter || ""}` : "";
			}
			if (!bankEntry) {
				bundle.redFlags.push(`Widget type "${type}" has no boundary-bank entry — heading-terminates default applied.`);
			}

			// ---- openers: walk BACK to the [Activity N] wrapper -----------
			// The widget belongs to the nearest preceding [Activity] whose
			// run reaches here without an intervening terminator. Crucially
			// (as in OSAI301 1A), the cv2 box must hold ONLY the widget + its
			// data: the activity wrapper, its title, and its instruction
			// [body] stay OUTSIDE the box as activity-level content, and any
			// content ABOVE the [activity] tag (e.g. a section [body] +
			// [video]) is never touched. So the lookback stops AT the
			// [activity] tag and records it as the bundle's owner; it does
			// not slurp the activity's lead body into the box.
			let s = i - 1;
			let activityIdx = -1;
			// The `[interactive: video]` / `[interactive: image]` bracket resolves its ELEMENT as the
			// primary and carries `activity` only through the alias word "interactive". The lookback
			// still takes it as the OWNER (the gold boxes the group it leads), but the span is not
			// SWALLOWED as the box opener: the owner becomes a synthetic bare opener and the span
			// itself is the box's first LEAD item, rendered through the body loop's own element path
			// (the lead_media rule) — so the writer's media line surfaces (its embed, or the "no URL"
			// flag) instead of vanishing (AGH1004 / AGH1005 / AGH1006, TWHA902, TWHK901).
			// Data: BoundaryBank._meta.opener_rule.owner_alias_exclude   Env: OWNERALIAS_OFF
			const _oaeCfg = bank._meta.opener_rule.owner_alias_exclude;
			const _oaeOn = !!_oaeCfg && _oaeCfg.enabled !== false
				&& !(typeof process !== "undefined" && process.env && process.env[_oaeCfg.env || "OWNERALIAS_OFF"]);
			const _oaeWords = new Set((_oaeCfg && _oaeCfg.alias_words) || []);
			const _oaeTags = new Set((_oaeCfg && _oaeCfg.element_tags) || []);
			const _oaeNoHow = new Set((_oaeCfg && _oaeCfg.exclude_primary_hows) || []);
			// the titled «[interactive: video – <title>]» span parses as "embedded" but is an alias element too
			// (owner_alias_exclude.titled_form; env ALIASTITLED_OFF)
			const _oaeTf = _oaeCfg && _oaeCfg.titled_form;
			const _oaeTfRe = _oaeTf && _oaeTf.enabled !== false && _oaeTf.pattern
				&& !(typeof process !== "undefined" && process.env && process.env[_oaeTf.env || "ALIASTITLED_OFF"])
				? new RegExp(_oaeTf.pattern, "i") : null;
			const _isAliasElement = (p) => _oaeOn && p.parse.primary?.tag !== "activity" && p.parse.primary?.tag != null
				&& _oaeTags.has(p.parse.primary.tag)
				&& (!_oaeNoHow.has(String(p.parse.primary.how ?? "")) || (!!_oaeTfRe && _oaeTfRe.test(String(p.text ?? ""))))
				&& p.parse.tags.some((t) => t.tag === "activity" && _oaeWords.has(String(t.raw ?? t.alias ?? "").toLowerCase()));
			// The walk never reaches back across a page boundary the splitter consumed (a single-file
			// page's [End page]): the first content item after it carries the boundary, and the walk
			// may read that item but nothing before it. Data opener_rule.page_boundary_stop; env
			// OPENERPAGE_OFF.
			const _pbsCfg = bank._meta.opener_rule.page_boundary_stop;
			const _pbsOn = !!_pbsCfg && _pbsCfg.enabled !== false
				&& !(typeof process !== "undefined" && process.env && process.env[_pbsCfg.env || "OPENERPAGE_OFF"]);
			let _pbsStopped = null;
			while (s >= 0) {
				const prev = items[s];
				if (prev.consumedBy !== undefined) break;
				if (prev.type === "tag" && prev.parse.tags.some((t) => t.tag === "activity")) {
					activityIdx = s; break;                 // found the owner
				}
				const _atBoundary = _pbsOn && prev._afterPageBoundary === true;
				// cross the activity's own heading / lead body / media —
				// these sit between [Activity] and the widget tag — but a
				// terminator or a NON-opener tag stops the walk
				if (prev.type === "black") { if (_atBoundary) { _pbsStopped = prev; break; } s--; continue; }
				if (prev.type === "tag" && (!prev.parse.primary || openerTags.has(prev.parse.primary?.tag))
					&& prev.parse.primary?.tag !== "activity") { if (_atBoundary) { _pbsStopped = prev; break; } s--; continue; }
				break;
			}
			if (_pbsStopped) {
				run?.AddNote?.("info", "InteractiveScanner",
					`${type}: the opener walk stopped at the page boundary before «${String((_pbsStopped.blackAfter || _pbsStopped.text || "")).replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim().slice(0, 60)}» — the widget opens its own box on its page (opener_rule.page_boundary_stop).`);
			}

			// AN ACTIVITY THAT ENDS AT ITS OWN BUTTON DOES NOT OWN THE WIDGET BEHIND A LATER HEADING
			// (opener_rule.button_ends_lead; env BTNENDLEAD_OFF): «[Activity 3C] / [body] / [button] Go to journal / [H3] Applying
			// our knowledge / [body] … / [Clickdrop 1]» — the writer's journal or upload button is the last thing of the activity;
			// the heading starts the next section, and the widget after it is that section's own.
			if (activityIdx >= 0) {
				const _belCfg = bank._meta.opener_rule.button_ends_lead;
				if (_belCfg && _belCfg.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[_belCfg.env || "BTNENDLEAD_OFF"])) {
					let _btnAt = -1;
					for (let q = activityIdx + 1; q < i; q++) {
						const x = items[q];
						if (x.type !== "tag") continue;
						const xp = x.parse?.primary;
						if (_btnAt < 0) { if (xp && (_belCfg.button_tags ?? ["button"]).includes(xp.tag)) _btnAt = q; continue; }
						if (xp && /^(?:h[2-5]|heading)$/i.test(String(xp.tag || ""))) { activityIdx = -1; break; }
					}
				}
			}
			// A SUB-HEADING AFTER THE ACTIVITY'S CONTENT STARTS THE WIDGET'S OWN SECTION (opener_rule.heading_ends_lead; env
			// HEADACCEND_OFF): «[Activity 3A] / the poem / [H4] Digging deeper … / [body] … / [Accordion 1]» — the heading after the
			// activity's content, with a paragraph after it, opens the next section; the accordion is that section's own.
			if (activityIdx >= 0) {
				const _hel = bank._meta.opener_rule.heading_ends_lead;
				if (_hel && _hel.enabled !== false && (_hel.types ?? []).includes(type)
					&& !(typeof process !== "undefined" && process.env && process.env[_hel.env || "HEADACCEND_OFF"])) {
					const _hRe = new RegExp(_hel.heading_pattern ?? "^(?:h[2-5]|heading)$", "i");
					const _isPara = (x) => (x.type === "black" && String(x.text ?? "").trim() !== "")
						|| (x.type === "tag" && x.parse?.primary?.tag === "body");
					const _minC = _hel.min_content_items ?? 2;
					const _hasText = (x) => (x.type === "black" && String(x.text ?? "").trim() !== "") || (x.type === "tag" && !!x.parse?.primary);
					let _nC = 0, _head = -1, _after = false;
					for (let q = activityIdx + 1; q < i; q++) {
						const x = items[q], xp = x.type === "tag" ? x.parse?.primary : null;
						if (xp && _hRe.test(String(xp.tag || ""))) { if (_nC >= _minC) { _head = q; _after = false; } continue; }
						if (_head >= 0) { if (_isPara(x)) _after = true; }
						else if (_hasText(x)) _nC++;
					}
					if (_head >= 0 && _after) activityIdx = -1;
				}
			}
			if (activityIdx >= 0) {
				// the bundle is OWNED by an activity: the converter renders
				// the activity wrapper + everything between it and the widget
				// as activity-level content, then the cv2 box (widget + data)
				// nested inside. Mark the activity + in-between items so the
				// converter knows this range is one activity unit.
				if (_isAliasElement(items[activityIdx])) {
					// The aliased element span opens the box as a SYNTHETIC bare opener and joins the
					// lead as its own element (rendered by the converter's lead loop — media through #element,
					// a heading as the title); the box keeps its positional letter.
					bundle.activityOwner = { type: "tag", parse: { tags: [], numbers: [], primary: null }, blackAfter: "", _aliasElementOwner: true };
					bundle.activityLeadItems = items.slice(activityIdx, i); // the span itself + title/body/media before the widget
				} else {
					bundle.activityOwner = items[activityIdx];
					bundle.activityLeadItems = items.slice(activityIdx + 1, i); // title/body/media before the widget
					bundle.activityId = items[activityIdx].parse.numbers[0]?.toUpperCase() ?? bundle.activityId;
				}
				bundle.startIndex = activityIdx;
				bundle.openerItems = [];   // nothing goes INSIDE the box from the openers
			} else {
				// no activity wrapper (inline widget) — box starts at the tag
				bundle.openerItems = [];
				bundle.startIndex = i;
			}

			// capture the activity id + heading from the openers
			for (const op of bundle.openerItems) {
				if (op.type !== "tag") continue;
				const tag = op.parse.primary?.tag;
				if (tag === "activity" && op.parse.numbers.length) {
					bundle.activityId = op.parse.numbers[0].toUpperCase();
				}
				if (tag === "activity heading" || tag === "heading") {
					// original-case: embedded payload first, following text second
					bundle.headingText = (normaliser.RenderText(op.text) || op.blackAfter).trim();
				}
			}
			// id may also ride on the interactive tag itself ([Activity 7 drag and
			// drop]) — but ONLY when the span genuinely carries the [Activity] tag.
			// A widget's own trailing number ([Flipcard 1], [Accordion 2]) is a
			// PANEL index, not an activity id, and must not enable cross-widget
			// absorption (in XGF9001 a flipCard "1" would otherwise swallow the page).
			if (!bundle.activityId && it.parse.numbers.length
				&& it.parse.tags.some((t) => t.tag === "activity")) {
				bundle.activityId = it.parse.numbers[0].toUpperCase();
			}

			// the interactive tag's own trailing text is learner-facing
			// content for the widget (or an embedded instruction — both are
			// members; instruction detection happens per-member below)
			this.#collectMember(bundle, it, run);

			// ---- members: walk FORWARD until a terminator -----------------
			bundle.endIndex = this.#swallowMembers(bundle, items, i + 1, headingTerminates, absolute, run, normaliser);
			// THE HEADING-THEN-TABLE SHAPE AFTER AN EMPTY TYPED-WIDGET INVOCATION TAKES THE OWNER
			// FORM (the normal-widget-path twin of the heading-led owner rule). See #headingTableOwner.
			// Data opener_rule.heading_table_owner; env HEADTABLE_OFF.
			this.#headingTableOwner(bundle, items, i, headingTerminates, absolute, run, normaliser);
			// GATHER THE WHOLE INFERRED SERIES, OR NONE OF IT. A bare-series bundle is a guess
			// about a widget the writer never named, so it is only worth making when the capture
			// actually reaches the series the guess was based on. If a terminator truncates it
			// short of the SECOND marker, the bundle can only ever hold one pane — below every
			// builder's min_panes/min_slides floor — so it would decline and leave a developer
			// hand-off box standing where readable body text belongs. SCFUN01-0.0 is the live
			// case: its writer closes each pane with an explicit "[end tab]", which is a
			// CONTAINER_CLOSE and rightly ends the walk after the first. Abandoning the bundle
			// here leaves every item unconsumed, so that page converts as ordinary content — the
			// never-half-build rule applied at the gathering step rather than the building one.
			if (bareSeries && bundle.endIndex <= bareSeries.secondIndex) {
				for (const m of bundle.memberItems) if (m) m.consumedBy = undefined;
				continue;
			}
			// TRAILING MEDIA: a [video]/[audio] the writer placed AFTER the
			// widget's content is swallowed as a member, but the human renders it
			// as its OWN element. Trim it back out so the normal converter path
			// emits it standalone (data: BoundaryBank._meta.member_rule.trailing_media_extract).
			// (the lesson's next section first: member_rule.page_section_resumes; env PAGESECTION_OFF)
			bundle.endIndex = this.#trimPageSection(bundle, bundle.endIndex, items, run);
			bundle.endIndex = this.#trimTrailingMedia(bundle, bundle.endIndex, items);
			// BACKWARD LEAD-PAIR ABSORB. The forward scan that captures members always starts at the
			// FIRST interactive tag, so a REPEATING (lead-in label, widget) series always loses its
			// very first label — it sits ABOVE (before) the tag, outside the scanned range. Having
			// captured the members, detect the clean widget-first alternation pattern and walk back UP
			// through the preceding items to recover that missed leading label (this extends
			// startIndex backward; the ownership-marking loop below then consumes it along with
			// everything else). See #absorbLeadingPattern for the full explanation. Data
			// member_rule.leading_pattern_absorb; env INTLEADPAIR_OFF.
			this.#absorbLeadingPattern(bundle, items, i);
			// BACKWARD SAME-BLOCK AVATAR ABSORB. A speech bubble the writer typed as
			// ONE PARAGRAPH — "[Image] <words> <title> [LINK: iStock url] [speech bubble] <text>" —
			// splits into separate red-span ITEMS, so the [image] sits just ABOVE the invocation and
			// outside the bundle. Recover it (same source BLOCK only) so the builder can emit the
			// human's one-row avatar+bubble instead of a loose image followed by a hand-off box.
			// See #absorbSameBlockImage. Data member_rule.same_block_image_absorb; env SBNOTBL_OFF.
			this.#absorbSameBlockImage(bundle, items, i);
			// BACKWARD SAME-BLOCK LABEL ABSORB. A modal the writer typed as ONE
			// LINE — "<the visible label> [Pop-out] <the pop-out content>" — splits into a
			// black item then the tag, so the FIRST modal's label sits just ABOVE the
			// invocation and outside the bundle while every later one is captured. Recover it
			// (same source BLOCK only) so the builder can emit the human's
			// div.button.TKmodalButton trigger instead of dropping the label.
			// See #absorbSameBlockLabel. Data member_rule.same_block_label_absorb; env MODALLEAD_OFF.
			this.#absorbSameBlockLabel(bundle, items, i);
			// A BARE GENERIC INVOCATION bundle — the standalone "[Interactive]" re-tag
			// (Tag_Lexicon qualifier_alias_demote.standalone_becomes) — that captured
			// NOTHING AT ALL (no forward members, no backward absorb, no learner text on its
			// own opener) DISSOLVES here rather than shipping an EMPTY dashed placeholder
			// box: the item is left unconsumed and flows down the ordinary unhandled-tag path
			// (a cv2 instruction note). These are the bare spans whose invocation names a
			// widget but whose content the walk could not reach. A bundle that captured
			// ANYTHING (AGH1001-01: instruction line + data table) is untouched.
			// Data member_rule.bare_invocation_dissolve_empty; rides env INTALIAS_OFF.
			// A bundle is "too thin" when it captured NO data table and under
			// min_member_chars of member text — nothing buildable was specified, so the
			// items are left unconsumed: a captured [image]/media member then renders
			// down its NORMAL standalone path (visible Mode P/D placeholder) and the
			// invocation itself down the unhandled-tag/note path. A TABLE member always
			// keeps the bundle (the table IS the buildable widget data, however short its text).
			const _bid = DataService.Data.BoundaryBank._meta.member_rule.bare_invocation_dissolve_empty;
			if (_bid && _bid.enabled !== false && (_bid.types ?? []).includes(bundle.type)) {
				let _chars = 0;
				for (const m of (bundle.memberItems ?? [])) {
					// count the RENDERED length: the writer's **bold**/*italic* markers
					// are formatting, not content (a short bold title must not clear the
					// threshold on its markers alone)
					_chars += (((m.type === "black" ? m.text : m.blackAfter) ?? "")
						.replace(/\*/g, "").trim()).length;
				}
				if (!(bundle.tables ?? []).length && _chars < (_bid.min_member_chars ?? 40)) {
					continue;
				}
			}
			// THE INQUIRY SIDE-TABS LIST IS THE CRUMB LIST, NOT A WIDGET. On a registry-known Inquiry module's
			// single-file page, a `tabs` bundle opened by the `[Side tabs]` instruction whose members are only the
			// tab labels (red `[Tab N] <label>` subtags or black `Tab N – <label>` lines), followed by at most
			// trailing_max other items (the first panel's swallowed heading, a callout), is RELEASED: no bundle, no
			// hand-off box; the instruction, the black label lines and the trailing items stay free (the inquiry
			// template's black-list reader wants the instruction free, and the heading opens its panel), while each
			// red `[Tab N] <label>` item is marked consumed by the crumb list itself (no bundle) — the inquiry branches
			// still read its label from the page items, as they did when a widget had eaten it, but it no longer
			// counts as a free tab item, which would flip the page into the empty-opener mode and open a bare panel.
			// Data member_rule.inquiry_side_tabs_crumb_list; env SIDETABSLIST_OFF.
			{
				const _crumb = this.#inquirySideTabsCrumbList(bundle, items, run);
				if (_crumb) {
					// the instruction too: left free it reads as a fallback panel OPENER (its bracket matches the
					// side-tab opener patterns) and opens a bare extra panel; the black-list reader accepts the mark
					if (_crumb.instrIdx >= 0) items[_crumb.instrIdx].consumedBy = "inquiry-crumb-list";
					for (const k of _crumb.labelTagIdx) items[k].consumedBy = "inquiry-crumb-list";
					run?.AddNote?.("info", "InteractiveScanner", "the side-tabs label list is the inquiry page's crumb list, not a tabs widget — released to the page (its labels read as crumbs, nothing rendered).");
					continue;
				}
			}
			// FLIP CARDS TYPED AS FRONT AND BACK LINES (data flipCard.face_run; env FACERUN_OFF): the capture above stopped inside the set
			if (bundle.type === "flipCard" && !(bundle.tables ?? []).length) {
				const fr = InteractiveScanner.#faceRun(items, i + 1);
				if (fr && fr.end > bundle.endIndex) { bundle._faceRun = fr; bundle.memberItems = items.slice(i + 1, fr.end); bundle.endIndex = fr.end; }
			}
			// a numbered slider set runs past a sound request typed in one of its rows (hintSlider.last_forms.numbered_side; env HSLLASTFORMS_OFF)
			const hlf = bundle.type === "hintSlider" ? DataService.Data.EmitTemplates.interactive_builders?.hintSlider?.last_forms : null;
			if (hlf && hlf.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[hlf.env ?? "HSLLASTFORMS_OFF"])) {
				const sideRe = new RegExp(hlf.numbered_side, "iu"), num = (x) => (x?.type === "tag" && x.parse?.primary?.tag === "hint slider" ? Number(sideRe.exec(String(x.text ?? ""))?.[1] ?? 0) : 0);
				let last = num(items[bundle.startIndex]), end = bundle.endIndex;
				if (last === 1) {
					for (let k = bundle.startIndex + 1; k < items.length; k++) {
						const x = items[k], n = num(x);
						if (n && (n === last || n === last + 1)) { last = n; end = Math.max(end, k + 1); continue; }
						if ((x.type === "black" && new RegExp(hlf.sound_rest, "iu").test(String(x.text ?? "").trim())) || x.parse?.primary?.tag === "info trigger") { if (end === k) end = k + 1; continue; }
						if ((x.type === "black" || !x.parse?.primary) && !/[\p{L}\p{N}]/u.test(String(x.text ?? "").replace(/\[\/?RED TEXT\]/g, "") + String(x.blackAfter ?? ""))) continue;
						break;
					}
					if (end > bundle.endIndex) { bundle.memberItems = items.slice(i, end); bundle.endIndex = end; }
				}
			}
			// the first statement of a list whose words pop out stands on the line before the list (modal.statements; env POPSAYS_OFF)
			const pst = bundle.type === "modal" ? DataService.Data.EmitTemplates.interactive_builders?.modal?.statements : null;
			if (pst && pst.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[pst.env ?? "POPSAYS_OFF"]) && bundle.startIndex === i && i > 0) {
				const popRe = new RegExp(pst.pop, "iu"), prev = items[i - 1];
				if (popRe.test(String(items[i].text ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").trim()) && prev?.type === "black" && prev.consumedBy === undefined && /[\p{L}\p{N}]/u.test(String(prev.text ?? ""))
					&& (bundle.memberItems ?? []).filter((m) => m?.type === "tag" && popRe.test(String(m.text ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").trim())).length >= pst.min) {
					bundle.startIndex = i - 1; bundle.memberItems = [prev, ...bundle.memberItems];
				}
				// that line taken by the box that only asks for this list («[Insert quiz with two choices, with pop-outs]»): the two are one
				const ask = bundles.at(-1), said = (m) => /[\p{L}\p{N}]/u.test(String((m?.type === "black" ? m.text : m?.blackAfter) ?? ""));
				if (prev?.type === "black" && ask && prev.consumedBy === bundles.length - 1 && ask.endIndex === i && ask.type !== "dragAndDrop" && !(ask.tables ?? []).length && popRe.test(String(items[i].text ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").trim())
					&& new RegExp(pst.ask, "iu").test(items.slice(ask.startIndex, i).map((m) => String(m.text ?? "")).join(" ")) && items.slice(ask.startIndex, i - 1).every((m) => !said(m)) && said(prev)) {
					bundles.pop();
					for (const k of ["activityOwner", "activityId", "headingText", "activityLeadItems"]) if (bundle[k] === undefined || bundle[k] === null || bundle[k] === "") bundle[k] = ask[k];
					bundle.startIndex = ask.startIndex; bundle.memberItems = [...items.slice(ask.startIndex, i), ...bundle.memberItems];
				}
			}
			if (pst && pst.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[pst.env ?? "POPSAYS_OFF"]) && Array.isArray(bundle.activityLeadItems) && bundle.memberItems?.[0]?.type === "black") bundle.activityLeadItems = bundle.activityLeadItems.filter((m) => !(m?.type === "black" && bundle.memberItems.includes(m)));
			// a slider ends with its own line: the scale typed on its tag, or the last of its numbered statements (slider.last_forms.ends; env SLDLASTFORMS_OFF)
			const slf = bundle.type === "slider" ? DataService.Data.EmitTemplates.interactive_builders?.slider?.last_forms : null;
			if (slf && slf.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[slf.env ?? "SLDLASTFORMS_OFF"])) {
				let end = 0;
				if (new RegExp(slf.ends.line, "u").test(String(items[i].blackAfter ?? ""))) end = i + 1;
				else for (let k = i + 1, n = 1; k + 1 < bundle.endIndex; k += 2) {
					if (Number(/^\s*(\d+)[.)]\s+\S/.exec(items[k].type === "black" ? String(items[k].text) : "")?.[1]) !== n || !new RegExp(slf.ends.pair, "u").test(String(items[k + 1].text ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "")) || items[k + 1].parse?.primary) break;
					n++; end = n > 2 ? k + 2 : 0;
				}
				if (end && end < bundle.endIndex) { bundle.memberItems = items.slice(i, end); bundle.endIndex = end; bundle.tables = []; }
			}
			// a drop-down quiz whose choices are lines ends at the writer's «[End activity]» (loose_question_run.drop_down; env DDLINES_OFF)
			this.#dropLinesEnd(bundle, items);
			// mark ownership so the converter and later scans skip the range
			for (let k = bundle.startIndex; k < bundle.endIndex; k++) {
				items[k].consumedBy = bundles.length;
			}
			bundles.push(bundle);

			i = bundle.endIndex - 1;   // resume at the terminator (loop i++)
		}

		// ── activity numbering ──────────────────────────────────────────
		// Capture the writer's number whether inside the bracket ([Activity 1A],
		// 71% of templates) or just outside it ([Activity] 1A, ~1%); then ensure
		// per-page uniqueness in document order — ~30% of modules reuse a number
		// and the human developers renumber sequentially (a second 1A → 1B).
		const seenAct = new Set();

		// ── BILINGUAL activity-number assignment (reoMode only) ──
		// The bilingual activity NUMBER is a table ROW ("Activity 1A:" / "Ngohe 1A:") inside
		// the English|Māori content table, NOT an [Activity N] TAG, so the opener-lookback
		// above never set activityId for these widgets. Walk the items in order, track the
		// most recent activity-number row, and hand it to the FIRST following widget bundle
		// (claimed-per-row → one number = one box; a second bundle before the next row stays
		// inline, matching the finished page's single box per activity). Sets bundle.activityId +
		// bundle.reoActivity; ContentConverter's bundle path then opens the wrapper (reoAct).
		// Runs BEFORE the standard uniqueness loop so a stray standard id renumbers around it.
		// Data activity_wrapper.reo_bundle_activity; env REOACT_OFF. reoMode-scoped → standard
		// (non-bilingual) modules — where "Activity NX:" text can also coincidentally appear, e.g.
		// ENGS302 — are unaffected either way.
		// The OVERVIEW page is the tabbed menu, NEVER lesson activities — the finished pages ship
		// ZERO div.activity on a bilingual overview page. So even when the page splitter spills
		// lesson content onto the overview, no activity wrapper is built there — doing so would
		// pollute the menu page.
		const _reoActCfg = DataService.Data.EmitTemplates?.activity_wrapper?.reo_bundle_activity;
		const _reoActOn = reoMode && !page.isOverview && !!_reoActCfg && _reoActCfg.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.REOACT_OFF);
		if (_reoActOn) {
			const startMap = new Map();
			for (const b of bundles) if (!startMap.has(b.startIndex)) startMap.set(b.startIndex, b);
			let lastNum = null, claimed = true;
			for (let idx = 0; idx < items.length; idx++) {
				if (items[idx].type === "table") {
					const n = this.#reoActivityNum(items[idx].block);
					if (n) { lastNum = n; claimed = false; }
				}
				const b = startMap.get(idx);
				if (b && !b.activityId && lastNum && !claimed && b.canonTag !== "activity") {
					let id = lastNum;
					while (seenAct.has(id)) id = this.#nextActivityId(id);
					b.activityId = id; b.reoActivity = true; seenAct.add(id);
					claimed = true;   // one number → one box; the next bundle waits for the next row
				}
			}
		}

		for (const b of bundles) {
			if (b.activityOwner === undefined && b.canonTag !== "activity") continue;
			let id = b.activityId;
			if (!id && b.activityOwner) {
				const m = (b.activityOwner.text || "").match(/activit(?:y|ies)\b[^a-z0-9]*#?\s*(\d+\s*[a-z]?)/i);
				if (m) id = m[1].replace(/\s+/g, "").toUpperCase();
				// The writer's number may ride in the opener's BLACK tail instead of the
				// coloured span ("[Activity] **1A**", as in the TEDC402 layout-table
				// family). Recovering the writer's own id — never inventing one — gives
				// the box the gold's `number="1A"`.
				// Data opener_rule.owner_id_from_tail; env SBOWNERID_OFF.
				if (!id && (DataService.Data.BoundaryBank._meta.opener_rule.owner_id_from_tail ?? false)
					&& !(typeof process !== "undefined" && process.env && process.env.SBOWNERID_OFF)) {
					const m2 = ((b.activityOwner.text || "") + " " + (b.activityOwner.blackAfter || ""))
						.match(/activit(?:y|ies)\b[^a-z0-9]*#?\s*(\d+\s*[a-z]?)/i);
					if (m2) { id = m2[1].replace(/\s+/g, "").toUpperCase(); b._idFromTail = true; }
				}
			}
			if (!id) continue;
			while (seenAct.has(id)) id = this.#nextActivityId(id);
			seenAct.add(id);
			b.activityId = id;
		}
		this.#weaveInsideBoxes(items, bundles, normaliser);
		return bundles;
	};

	/**
	 * Swallows members forward from startJ until the first terminator
	 * (the bank's member_rule: membership = "not a terminator"). Shared by
	 * the normal interactive path and the unclassified-activity path.
	 *
	 * @returns {number} endIndex — the item range consumed is [.., endIndex)
	 */
	/**
	 * Is this a bilingual `English|Māori` CONTENT table? (Mirrors the same check in
	 * BilingualBuilder.bilingualHeader: row-0 col-0 reads roughly "english", row-0 col-1 reads
	 * roughly "māori|te reo".) Such a table is the writer's reo/eng PROSE — never a widget, even
	 * when a body cell embeds an `[Interactive] [X]` reference — so `#interactiveInTable` must NOT
	 * capture it; it unfolds separately via `BilingualBuilder.bilingualTable` instead. This file has
	 * no access to the shared `Utils` helper class, so text folding for comparison (stripping
	 * `*`/red-marker/`🔴`/extra spaces) is done inline here rather than via Utils.Fold.
	 *
	 * @param {Object} block - a table block (block.rows = array of row arrays of cell text)
	 * @returns {boolean}
	 */
	static #bilingualContentTable(block) {
		const cfg = DataService.Data.EmitTemplates?.elements?.dual_language;
		const rows = block?.rows ?? [];
		if (!rows.length || !Array.isArray(rows[0]) || rows[0].length < 2) return false;
		const fold = (s) => String(s ?? "")
			.replace(/\u{1f534}|\[\/?RED TEXT\]|\*/gu, "").toLowerCase().trim();
		return new RegExp(cfg?.header_english || "english", "i").test(fold(rows[0][0]))
			&& new RegExp(cfg?.header_maori || "māori|maori|te reo", "i").test(fold(rows[0][1]));
	};

	/** «[Item] [» and a word and «]»: the picture asked for beside a word, its name kept for the designer's note (long_lesson.picture_name). */
	static #pictureNames(it) {
		const p = DataService.Data.EmitTemplates.elements?.dual_language?.content_table_guard?.long_lesson?.picture_name;
		if (!p) return;
		const re = new RegExp(p, "giu"), names = new Set();
		const rows = (it.block.rows ?? []).map((r) => (r ?? []).map((c) => (typeof c === "string" ? c.replace(re, (m, w) => { names.add(w.trim()); return ""; }) : c)));
		if (names.size) { it.block = { ...it.block, rows }; it._askedPictures = [...names]; }
	}

	/** Is this a whole lesson in two languages, with a widget asked for somewhere in its cells? (dual_language.content_table_guard.long_lesson; env REOLONGTABLE_OFF) */
	static #longLessonTable(block) {
		const c = DataService.Data.EmitTemplates?.elements?.dual_language?.content_table_guard?.long_lesson;
		if (!c?.enabled || (typeof process !== "undefined" && process.env && process.env[c.env])) return false;
		const rows = (block?.rows ?? []).filter((r) => (r ?? []).some((x) => String(x?.text ?? x ?? "").trim()));
		if (!rows.length || !rows.every((r) => r.length <= 2) || BilingualBuilder.isActivityMarker(block)) return false;
		if (rows.length > 1 && rows[0].length === 2 && rows[0].every((x) => new RegExp(c.section, "iu").test(String(x?.text ?? x ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]|\*/gu, "").trim()))) return true;
		const n = [0, 1].map((k) => rows.map((r) => String(r[k]?.text ?? r[k] ?? "").replace(/\u{1f534}\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}/gu, " ").split(/\s+/).filter((w) => /\p{L}/u.test(w)).length).reduce((a, b) => a + b, 0));
		return n.every((x) => x >= c.min_words);
	}

	/** Do a bilingual table's cells name the student upload box and no drop-down quiz? (dual_language.content_table_guard.upload_cell; env REOUPLOADCELL_OFF) */
	static #uploadCellTable(block) {
		const cfg = DataService.Data.EmitTemplates?.elements?.dual_language?.content_table_guard?.upload_cell;
		if (!cfg || cfg.enabled === false || (typeof process !== "undefined" && process.env && process.env[cfg.env || "REOUPLOADCELL_OFF"])) return false;
		const t = (block?.rows ?? []).flat().map((c) => String(c?.text ?? c ?? "")).join("\n");
		return new RegExp(cfg.pattern, "i").test(t) && !new RegExp(cfg.refuse_pattern, "i").test(t);
	}

	/**
	 * Is this a HEADERLESS bilingual section table — no «English ║ Māori» header row, but a first row whose two
	 * cells both open with a heading tag — whose cue would make a widget the cell renderer builds in place? Such a
	 * table is the section's reo/eng prose and is left to BilingualBuilder (its in-cell carousel / tick list / video /
	 * dropbox button render there); a cue that needs its own data rows (flipCard, dragAndDrop, an embedded activity)
	 * is not released. Data dual_language.content_table_guard.headerless_sections; env REOSECTIONTABLE_OFF.
	 *
	 * @param {Object} block - a table block
	 * @param {string} type - the widget type #interactiveInTable would assign
	 * @returns {boolean}
	 */
	static #headerlessSectionTable(block, type) {
		const cfg = DataService.Data.EmitTemplates?.elements?.dual_language?.content_table_guard?.headerless_sections;
		if (!cfg || cfg.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "REOSECTIONTABLE_OFF"])) return false;
		// The inline REQUEST types release the table too — a bare «[Hover definition]» or a «[Tabs: …]» layout note typed
		// inside the introduction's prose cell is the writer's note, never a widget with data rows (PMT101, TRR108 — their
		// introduction tables were captured whole and the overviews showed no learner text). Data
		// headerless_sections.release_requests; env REOSECTIONREQ_OFF (the carousel release alone).
		const rq = cfg.release_requests;
		const rqOn = !!rq && rq.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[rq.env ?? "REOSECTIONREQ_OFF"]);
		const types = [...(Array.isArray(cfg.release_types) ? cfg.release_types : []), ...(rqOn && Array.isArray(rq.types) ? rq.types : [])];
		if (!types.includes(type)) return false;
		const rows = block?.rows ?? [];
		if (!rows.length || !Array.isArray(rows[0]) || rows[0].length < 2) return false;
		const strip = (s) => String(s ?? "").replace(/🔴|\[\/?RED TEXT\]|\*/g, "");
		const re = new RegExp(cfg.paired_heading_pattern ?? "^\\s*\\[\\s*h[1-3]\\s*\\]", "i");
		if (re.test(strip(rows[0][0])) && re.test(strip(rows[0][1]))) return true;
		// The module-introduction table's paired LABEL row («Module Introduction ║ Kōwae Ako Whakataki», bold text with no
		// heading tag — PMT101) is a paired row too. Data release_requests.paired_label_pattern.
		if (rqOn && rq.paired_label_pattern) {
			const lre = new RegExp(rq.paired_label_pattern, "iu");
			return lre.test(strip(rows[0][0])) && lre.test(strip(rows[0][1]));
		}
		return false;
	};

	/**
	 * Does this table OPEN a bilingual SECTION (a `[H1] N.M` decimal sub-section number, e.g.
	 * 1.1 / 2.3)? Mirrors `BilingualBuilder.bilingualSectionNum`. A widget bundle must TERMINATE
	 * at one, so it never swallows the next section's heading into itself (which would produce an
	 * over-extended activity box covering more than one section). Robust to `**bold**` /
	 * `🔴[RED TEXT]` cell markers.
	 *
	 * @param {Object} block - a table block
	 * @returns {boolean}
	 */
	static #sectionOpenerRe = /\[\s*h1\s*\]\s*\d+\.\d+/i;
	static #pairedHeadingTable(block, cellPattern) {
		const row = (block?.rows ?? [])[0];
		if (!Array.isArray(row) || row.length !== 2) return false;
		const re = new RegExp(cellPattern ?? "^\\s*\\[\\s*h[1-6]\\s*\\]", "i");
		return row.every((c) => re.test(String(c ?? "").replace(/🔴|\[\/?RED TEXT\]|\*/g, "")));
	};

	static #bilingualSectionOpener(block) {
		const rows = block?.rows ?? [];
		if (!rows.length || !Array.isArray(rows[0]) || rows[0].length < 2) return false;
		const strip = (s) => String(s ?? "").replace(/🔴|\[\/?RED TEXT\]|\*/g, "");
		for (let r = 0; r < Math.min(rows.length, 3); r++)
			for (const c of (rows[r] || []))
				if (InteractiveScanner.#sectionOpenerRe.test(strip(c))) return true;
		return false;
	};

	/**
	 * Is this tag item a standalone RED "Phase N" fundamentals phase delimiter? (No resolved
	 * primary tag, class noise/instruction, ENTIRE folded text matching the phase_text
	 * delimiter_pattern, on a fundamentals single-file module.) Some fundamentals-style modules
	 * mark where one "phase" of the lesson ends and the next begins using plain red text like
	 * "Phase 2" rather than a bracketed tag. Used by #swallowMembers (which has no access to this
	 * method's enclosing scope, so it calls it directly) as a HARD member-walk terminator — the red
	 * twin of terminators_absolute_text (never a member of any widget, always ends capture). Data
	 * fundamentals_panels.phase_text.red_delimiter (+ scanner_hard_terminator); env
	 * FUNPANRED_OFF.
	 *
	 * This method ALSO accepts a second, BRACKETED phase-boundary OPENER shape used by a different
	 * family of modules: "[Phase one content begins]"/"[Start of phase two content]" — without this,
	 * a widget such as an engagement quiz could swallow the next phase's opener bracket, trapping
	 * the phase boundary marker inside the widget's captured content instead of letting it end the
	 * widget. OPENER pattern only — the matching CLOSER form ("[End of Phase One]") never needs this
	 * same protection (a widget never tries to consume it); the call site's !primary guard already
	 * excludes closers anyway, since they resolve to "end other"/"end page" directives rather than
	 * a plain red span. Data fundamentals_panels.phase_text.bracketed_delimiter
	 * (+ scanner_hard_terminator); env FUNPANBRACKET_OFF.
	 *
	 * @param {Object} it - a page item (item.type, item.parse)
	 * @param {ConversionRun} run - for resolvedRules.body_class / page_model
	 * @returns {boolean}
	 */
	/**
	 * Is this item a TILE-PAGE marker (`[Tile N content]` / `[Tile N]`) on a page
	 * the tile-page dialect governs? The marker resolves to the `shape n` SUBTAG, so it is
	 * recognised by its FOLDED TEXT (tile_pages.marker_pattern, never the ENDS form). Gated to
	 * the fundamentals body class + the single-file page model + a tile_pages registry row for
	 * this module (its series, else its subject|template_phase group) — the same gate
	 * ContentConverter.#tilePagesPrepass applies, so the scanner and the pre-pass agree on
	 * exactly which pages the markers are boundaries. Data
	 * fundamentals_panels.tile_pages (scanner_hard_terminator); env TILEPAGE_OFF.
	 *
	 * @param {Object} it - a page item
	 * @param {ConversionRun} run
	 * @returns {boolean}
	 */
	/** Is this item an INQUIRY PANEL OPENER that must END the open bundle's member
	 *  capture? The opener resolves to the `tab n` SUBTAG (`[Tab N]`, `[New tab]`, `[New side tab]`,
	 *  `[Insert Right click tab – …]`; never the `end tab n` CONTAINER_CLOSE, which already
	 *  terminates). #swallowMembers stops at the bank's absolute terminators, CONTAINER_CLOSE,
	 *  PAGE_BOUNDARY and h2–h5 — never at a sub-tag — so an un-closed carousel / flip-card capture
	 *  would run THROUGH the next opener and take the whole panel (CEDR401 `[Tab 5] Surprises in
	 *  the data` up to `[Tab 6]`; TWHA902's `[Tab 4]` / `[Tab 6]` / `[Tab 9]`); the empty-opener
	 *  recovery handles only a TRAILING empty opener. Gated to a registry-known Inquiry module
	 *  (`module_meta.template_type`, the template fallback's own scope) on a single-file page, and
	 *  never to a real `[tabs]` widget (its `[Tab N]` are its members). Data
	 *  inquiry_tabs.opener_stops_capture; env INQOPENER2_OFF.
	 *
	 * @param {Object} it - a page item
	 * @param {Object} bundle - the open bundle
	 * @param {ConversionRun} run
	 * @returns {boolean}
	 */
	static #inquiryOpenerMarker(it, bundle, run) {
		// «[Side tab navigation] The Smaller Pattern» opens the page's next section: an interactive left open before it ends there, or
		// the section would lose its name and its place (side_tab_nav.stops_capture; env SIDETABSTOP_OFF)
		const nav = DataService.Data.EmitTemplates?.body_region?.inquiry_tabs?.side_tab_nav, sc = nav?.stops_capture;
		if (sc && sc.enabled !== false && nav.enabled !== false && it?.type === "tag" && !(typeof process !== "undefined" && process.env && process.env[sc.env ?? "SIDETABSTOP_OFF"])) {
			const red = String(it.text ?? "");
			if (new RegExp(nav.nav_tag_pattern, "i").test(red) && (String(it.blackAfter ?? "").trim() || red.replace(/\[[^\]]*\]/g, " ").trim())) return true;
		}
		const cfg = DataService.Data.EmitTemplates?.body_region?.inquiry_tabs?.opener_stops_capture;
		if (!cfg || cfg.enabled === false) return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "INQOPENER2_OFF"]) return false;
		if (!it || it.type !== "tag") return false;
		const p = it.parse?.primary;
		if (!p || p.directive !== "SUBTAG") return false;
		const tag = String(p.tag || "");
		if (!/\btab\b/i.test(tag) || /^end\b/i.test(tag)) return false;
		if (bundle && (bundle.type === "tabs" || bundle.canonTag === "tabs")) return false;
		// An EXPlore stage page's tab opener (PageSplitter flagged it `_stageOpener`) ends the capture too: the
		// panel it opens is the stage page's inquiry panel (EXBP901's "[New tab] Keep track of progress" inside a carousel
		// capture). Data inquiry_tabs.template_fallback.stage_dialect; env EXSIDETAB_OFF.
		if (it._stageOpener === true) {
			const sd = DataService.Data.EmitTemplates?.body_region?.inquiry_tabs?.template_fallback?.stage_dialect;
			if (sd && sd.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[sd.env || "EXSIDETAB_OFF"])) return true;
		}
		// a panel OPENER carries a digit (`[Tab 5]`), a label (`[New tab] Organisation for school`, `[Tab 4] Body
		// language`, `[Tab 2 – Scenario]`) or the `new … tab` form; a BARE `[Tab]` is a `[Tabs]` widget's member
		// (TWHR907's third tab inside a drop-down capture) and never a boundary
		const inner = String(it.text || "").replace(/\[\/?RED TEXT\]|\u{1f534}/gu, "");
		const br = /\[([^\]]*)\]\s*(.*)$/s.exec(inner);
		const bracket = br ? br[1] : inner, tail = br ? br[2] : "";
		const labelled = !!String(it.blackAfter || "").trim() || !!tail.replace(/\[[^\]]*\]/g, "").trim()
			|| /[A-Za-z]/.test(bracket.replace(/\b(?:tab|tabs|new|side|insert|right|click)\b/gi, "").replace(/\d/g, ""));
		if (!/\d/.test(bracket) && !labelled && !/\bnew\b/i.test(bracket)) return false;
		const tt = String(DataService.Data.ModuleStructureIndex?.module_meta?.[String(run?.moduleCode || "")]?.template_type ?? "");
		if (!(cfg.template_types || ["Inquiry"]).map(String).includes(tt)) return false;
		if (cfg.single_file_only !== false && run?.resolvedRules?.page_model === "multi-file") return false;
		return true;
	};

	/**
	 * THE INQUIRY SIDE-TABS LIST IS THE CRUMB LIST, NOT A WIDGET (member_rule.inquiry_side_tabs_crumb_list; env
	 * SIDETABSLIST_OFF). True when the bundle is a `tabs` capture opened by the side-tabs instruction on a registry-known
	 * Inquiry module's single-file page and its members are tab labels only — red `tab n` subtags carrying a label, or
	 * black `Tab N – label` lines of at most label_max_words words, at least min_labels of them — followed by at most
	 * trailing_max other items (the first panel's swallowed heading, a callout). Returns { labelTagIdx } — the indices
	 * of the red `[Tab N] <label>` items, for the caller to mark consumed by the crumb list — or null when the bundle
	 * is not such a list.
	 *
	 * @param {Object} bundle - the captured bundle (startIndex .. endIndex over items)
	 * @param {Object[]} items - the page items
	 * @param {ConversionRun} run
	 * @returns {{labelTagIdx: number[]}|null}
	 */
	static #inquirySideTabsCrumbList(bundle, items, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.inquiry_side_tabs_crumb_list;
		if (!cfg || cfg.enabled === false) return null;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "SIDETABSLIST_OFF"]) return null;
		const types = (cfg.bundle_types ?? ["tabs"]).map(String);
		if (!types.includes(String(bundle?.type)) && !types.includes(String(bundle?.canonTag))) return null;
		const tt = String(DataService.Data.ModuleStructureIndex?.module_meta?.[String(run?.moduleCode || "")]?.template_type ?? "");
		if (!(cfg.template_types || ["Inquiry"]).map(String).includes(tt)) return null;
		if (cfg.single_file_only !== false && run?.resolvedRules?.page_model === "multi-file") return null;
		const strip = (s) => String(s ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/\s+/g, " ").trim();
		const instr = new RegExp(cfg.instruction_pattern || "^\\s*(?:insert\\s+)?side\\s*tabs?\\b", "i");
		const blackLabel = new RegExp(cfg.black_label_pattern || "^\\s*\\*{0,2}\\s*tab\\s*\\d+\\s*[–—:.\\-]\\s*\\S", "i");
		const labelHead = /^\s*\*{0,2}\s*tab\s*\d+\s*[–—:.\-]\s*/i;
		const maxWords = cfg.label_max_words ?? 8, minLabels = cfg.min_labels ?? 3, trailingMax = cfg.trailing_max ?? 2;
		let invocationSeen = false, labels = 0, trailing = 0, afterLabels = false, instrIdx = -1;
		const labelTagIdx = [];
		const words = (s) => s.replace(/\*/g, "").trim().split(/\s+/).filter(Boolean).length;
		const trail = () => { if (labels < minLabels) return false; afterLabels = true; return ++trailing <= trailingMax; };
		for (let k = bundle.startIndex; k < bundle.endIndex; k++) {
			const it = items[k];
			if (!it) continue;
			if (it.type === "tag") {
				const text = strip(it.text);
				const bracket = (/\[([^\]]*)\]/.exec(text) || [null, text])[1];
				const tag = String(it.parse?.primary?.tag || "");
				const tail = strip(it.blackAfter);
				if (!invocationSeen && instr.test(bracket)) {
					if (tail && !blackLabel.test(tail)) return null;      // body text on the instruction line → a real capture
					invocationSeen = true; instrIdx = k;
					if (tail) { if (words(tail.replace(labelHead, "")) > maxWords) return null; labels++; }
					continue;
				}
				if (!afterLabels && /\btab\b/i.test(tag) && !/^end\b/i.test(tag)) {
					const label = tail || text.replace(/\[[^\]]*\]/g, "").trim();
					if (!label || words(label) > maxWords) return null;
					labels++; labelTagIdx.push(k);
					continue;
				}
				if (!trail()) return null;
				continue;
			}
			if (it.type === "black") {
				const t = strip(it.text);
				if (!t) continue;
				if (!afterLabels && blackLabel.test(t)) {
					if (words(t.replace(labelHead, "")) > maxWords) return null;
					labels++;
					continue;
				}
				if (!trail()) return null;
				continue;
			}
			if (it.type === "table") return null;                       // a data table is widget content
			if (!trail()) return null;
		}
		if (!invocationSeen || labels < minLabels) return null;
		return { instrIdx, labelTagIdx };
	}

	static #tilePageMarker(it, run) {
		const tp = DataService.Data.EmitTemplates?.body_region?.fundamentals_panels?.tile_pages;
		if (!tp || tp.enabled === false || tp.scanner_hard_terminator === false) return false;
		if (typeof process !== "undefined" && process.env && process.env[tp.env || "TILEPAGE_OFF"]) return false;
		if (it.type !== "tag") return false;
		if (!/(^|\s)fundamentals(\s|$)/.test(run?.resolvedRules?.body_class || "")) return false;
		if (run?.resolvedRules?.page_model !== "single-file") return false;
		const folded = (it.parse?.folded ?? "").trim();
		if (new RegExp(tp.marker_ends_pattern || "^\\[tile\\s*\\d+\\s+content\\s+ends\\]$", "i").test(folded)) return false;
		// the tile markers, plus the page-structure instructions the pre-pass consumes
		// (the RHS side-tab navigation list and the tile-links table instruction) —
		// all of them section boundaries a widget must never swallow
		const pats = [tp.marker_pattern || "^\\[tile\\s*(\\d+)(?:\\s+content)?\\]$",
			...(tp.scanner_terminator_patterns ?? [tp.nav_tag_pattern, tp.tile_links_pattern]).filter(Boolean)];
		if (!pats.some((p) => new RegExp(p, "i").test(folded))) return false;
		const reg = tp.registry || {};
		if (reg.series?.[run?.moduleCode]) return true;
		const subj = (run?.moduleCode || "").match(/^[A-Za-z]+/)?.[0] || "";
		const rawPhase = run?.resolvedRules?.template_phase ?? "";
		const phase = DataService.Data.EmitTemplates?.skeleton?.template_attr_map?.[rawPhase] ?? rawPhase;
		const lk = `${subj}|${phase}`.toLowerCase();
		return Object.keys(reg.groups || {}).some((k) => k.toLowerCase() === lk);
	};

	/**
	 * Does this tag ask for the writer's next numbered item («[Insert item 7: …]») while the open widget was itself asked for
	 * as a numbered item («[insert item 6: carousel …]»)? Data member_rule.next_item_terminates; env NEXTITEM_OFF.
	 */
	static #nextNumberedItem(bundle, next) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.next_item_terminates;
		if (!cfg || cfg.enabled === false || !(cfg.types ?? []).includes(bundle?.type) || next?.type !== "tag") return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "NEXTITEM_OFF"]) return false;
		const id = (x) => new RegExp(cfg.pattern, "i").exec(String(x.text ?? ""))?.[1]?.toLowerCase();
		const a = [bundle.opener, ...(bundle.openerItems ?? []), ...(bundle.memberItems ?? []).slice(0, 1)].map((x) => (x ? id(x) : null)).find(Boolean), b = id(next);
		return !!a && !!b && a !== b;
	}

	/**
	 * Is this red span one of the Writers Template's own prompt lines (red_flag.omit_placeholders.phrases — the template's
	 * default text the writer never replaced), read after the lead cue the template types before it? Such a line marks
	 * where a page section's text begins, so an open widget capture ends there (member_rule.template_prompt_terminates;
	 * env PROMPTFENCE_OFF). Mirrors NotesAndComments.redFlag's omit test on the item's folded text.
	 * @param {Object} it - a page item (type tag, no primary tag)
	 * @returns {boolean}
	 */
	static #templatePromptLine(it) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.template_prompt_terminates;
		if (!cfg || cfg.enabled === false) return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "PROMPTFENCE_OFF"]) return false;
		if (!it || it.type !== "tag" || !(it.parse?.class === "noise" || it.parse?.class === "instruction")) return false;
		const op = DataService.Data.EmitTemplates?.red_flag?.omit_placeholders;
		if (!op || op.enabled === false || !Array.isArray(op.phrases) || !op.phrases.length) return false;
		let f = Utils.Fold(String(it.text ?? it.parse?.folded ?? "")).replace(/^[•\-*\s]+/, "").trim();
		if (op.lead_cue_pattern) f = f.replace(new RegExp(op.lead_cue_pattern, "i"), "").trim();
		if (!f) return false;
		return op.phrases.some((p) => (op.match === "prefix" ? (f === p || f.startsWith(p)) : f === p));
	};

	/** Does this item start the lesson text after an activity's answers: a [Body] after the table under «Answers:», or a line of words
	 *  after the key («1 = e. 2 = a.») under the task's table? Data unclassified.answers_given; env ANSWERSGIVEN_OFF. */
	static #afterAnswers(bundle, items, j, startJ) {
		const c = DataService.Data.EmitTemplates?.interactive_builders?.unclassified?.answers_given;
		if (!c?.enabled || !c.ends_box || (typeof process !== "undefined" && process.env && process.env[c.env])) return false;
		if (![bundle.type, ...(bundle.extraTypes ?? [])].every((t) => c.ends_box.types.includes(t))) return false;
		const plain = (m) => (m && m.type !== "table" ? `${m.text ?? ""} ${m.blackAfter ?? ""}`.replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, " ").replace(/\*\*|__/g, "").replace(/\s+/g, " ").trim() : "");
		const back = (k) => { while (k >= startJ && items[k]?.type !== "table" && !plain(items[k])) k--; return k; };
		const it = items[j], body = it.type === "tag" && it.parse?.primary?.tag === "body", words = it.type === "black" && plain(it).split(" ").length >= c.ends_box.min_words;
		if (!body && !words) return false;
		const p = back(j - 1), q = back(p - 1);
		if (q < startJ) return false;
		if (items[p].type === "table") return body && new RegExp(c.word_pattern, "i").test(plain(items[q]));
		const by = (items[q].block?.rows ?? items[q].rows ?? []).every((x) => String(typeof x?.[0] === "string" ? x[0] : x?.[0]?.text ?? "").replace(/[^\p{L}\p{N}]/gu, "").length > 1);   // letters alone stand for pictures
		return by && items[q].type === "table" && new RegExp(c.key_pattern, "i").test(plain(items[p]));
	}

	/**
	 * Is this item the writer's plain text straight after an unnamed activity's data table, with no further widget or data table
	 * ahead in the activity? Data member_rule.plain_text_resumes; env PLAINRESUME_OFF.
	 * @returns {boolean}
	 */
	static #plainTextResumes(bundle, items, j, absolute) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.plain_text_resumes;
		if (!cfg || cfg.enabled === false || (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "PLAINRESUME_OFF"])) return false;
		if (!bundle.activityOwner || !(bundle.tables ?? []).length || ![bundle.type, ...(bundle.extraTypes ?? [])].every((t) => (cfg.types ?? []).includes(t))) return false;
		const blank = (m) => m?.type === "black" && !String(m.text ?? "").trim();
		const next = items[j], text = String(next?.text ?? "").replace(/[*_]+/g, "").trim();
		if (next?.type !== "black" || !text || next.block?.list) return false;
		let b = j - 1;
		while (b >= 0 && blank(items[b])) b--;
		if (items[b]?.type !== "table" || new RegExp(cfg.data_line_pattern, "iu").test(text)) return false;
		if (text.split(/\s+/).length < (cfg.min_words ?? 4) && !new RegExp(cfg.label_pattern, "u").test(text)) return false;
		const layout = new RegExp(cfg.layout_table_lead, "i");
		const layoutLead = (m) => m?.type === "tag" && layout.test(String(m.text ?? "").replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, ""));
		let prev = next;
		for (let k = j + 1; k < items.length; k++) {
			const it = items[k];
			if (it.consumedBy !== undefined) break;
			if (blank(it)) continue;
			if (it.type === "table" && !layoutLead(prev)) return false;
			const p = it.type === "tag" ? it.parse?.primary : null;
			if (p) {
				if (p.directive === "INTERACTIVE") {
					// the writer's upload marker («[Button] … [Dropbox to trigger engagement]») is the activity's button, not another widget
					if (/drop\s*-?\s*box/i.test(`${p.fragment ?? ""} ${p.alias ?? ""}`)) break;
					return false;
				}
				if (["PAGE_BOUNDARY", "SECTION_MARKER", "CONTAINER_CLOSE"].includes(p.directive) || p.tag === "activity" || absolute.has(p.tag)
					|| /^h[1-5]$/i.test(p.tag ?? "")) break;
			}
			prev = it;
		}
		return true;
	}

	/**
	 * Is this item the first line of the text a widget note asks to embed («[Embed text or modal] …», then addresses, then the words)?
	 * Data member_rule.embed_text_request; env PLAINRESUME_OFF.
	 * @returns {boolean}
	 */
	static #embedTextStart(bundle, items, j) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.embed_text_request;
		if (!cfg || cfg.enabled === false || (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "PLAINRESUME_OFF"])) return false;
		if (!(cfg.types ?? []).includes(bundle.type)) return false;
		const plain = (s) => String(s ?? "").replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, " ").replace(/\s+/g, " ");
		const op = (bundle.memberItems ?? []).find((m) => m?.type === "tag");
		if (!op || !new RegExp(cfg.opener_pattern, "i").test(`${plain(op.text)} ${plain(op.block?.text)}`)) return false;
		const next = items[j], addr = new RegExp(cfg.address_pattern, "i");
		if (next?.type !== "black") return false;
		const text = String(next.text ?? "").replace(/[*_]+/g, "").trim();
		if (text.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length < (cfg.min_words ?? 2)) return false;
		return !addr.test(text) && !(next.block?.links ?? []).length && !addr.test(String(next.block?.text ?? ""));
	}

	/**
	 * Does the learner's text after a LINK-ONLY capture begin at this item? True for a [Body] / [H#] tag or a numbered line when
	 * every member the bundle holds is a link (an address in its words or runs, or a listed link tag), an empty line or an
	 * instruction span, at least one is a link, no table or media tag is held, and no further link or media member follows
	 * within the lookahead before the next widget opener or page boundary. The walk ends before it, so the questions, the
	 * journal button and anything after take the page path (member_rule.link_tail_terminates; env LINKTAIL_OFF).
	 * @param {Object} bundle - the open bundle
	 * @param {Object[]} items - the page items
	 * @param {number} j - the index of the item under test
	 * @returns {boolean}
	 */
	static #linkTailStart(bundle, items, j) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.link_tail_terminates;
		if (!cfg || cfg.enabled === false) return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "LINKTAIL_OFF"]) return false;
		if (![bundle.type, ...(bundle.extraTypes ?? [])].every((t) => (cfg.types ?? []).includes(t)) || (bundle.tables ?? []).length) return false;
		// an activity-owned capture keeps its walk: ending it would close the activity, and the finished pages keep the
		// learner's text inside the activity, outside the widget (inline_only)
		// — unless the box itself stays open for that text (activity_owned; env LINKTAILACT_OFF): the walk ends and the
		// owner's close site keeps the frame open, so the learner's text renders inside the activity after the box
		const ao = cfg.activity_owned;
		const aoOn = !!ao && ao.enabled !== false && !!bundle.activityOwner
			&& !(typeof process !== "undefined" && process.env && process.env[ao.env || "LINKTAILACT_OFF"]);
		if (cfg.inline_only !== false && bundle.activityId && !aoOn) return false;
		const next = items[j];
		const tagOf = (it) => String(it?.parse?.primary?.tag ?? "");
		const numRe = new RegExp(cfg.numbered_pattern ?? "^\\s*\\d+[.)]\\s+\\S");
		const opensTail = (next?.type === "tag" && /^(?:body|h[1-6])$/.test(tagOf(next)))
			|| (next?.type === "black" && numRe.test(String(next.text ?? "")));
		if (!opensTail) return false;
		const linkTags = new Set(cfg.link_tags ?? ["link"]), mediaTags = new Set(cfg.media_tags ?? ["image", "video", "audio"]);
		const btnRe = new RegExp(cfg.button_pattern ?? "button|journal", "i");
		const words = (it) => `${it?.text ?? ""} ${it?.blackAfter ?? ""}`;
		const mediaLinkRe = cfg.media_link_pattern ? new RegExp(cfg.media_link_pattern, "i") : null;
		const linkText = (it) => `${words(it)} ${(it?.block?.links ?? []).map((l) => `${l?.target ?? ""} ${l?.text ?? ""}`).join(" ")}`;
		const isMedia = (it) => (it?.type === "tag" && mediaTags.has(tagOf(it))) || (!!mediaLinkRe && mediaLinkRe.test(linkText(it)));
		const isLink = (it) => !isMedia(it) && (/https?:\/\//i.test(words(it)) || (it?.block?.links?.length ?? 0) > 0
			|| (it?.type === "tag" && linkTags.has(tagOf(it))));
		const members = (bundle.memberItems ?? []).filter(Boolean);
		if (!members.some(isLink) || members.some(isMedia)) return false;
		if (!members.every((m) => isLink(m) || (m.type === "black" && !String(m.text ?? "").trim())
			|| (m.type === "tag" && (!m.parse?.primary || m.parse.primary.directive === "INTERACTIVE")))) return false;
		const end = Math.min(items.length, j + (cfg.lookahead ?? 30));
		for (let k = j; k < end; k++) {
			const it = items[k];
			if (!it) continue;
			// a table or a pasted picture ahead may be the widget's slides: the capture keeps its walk
			if (it.type !== "black" && it.type !== "tag") return false;
			const dir = it.parse?.primary?.directive;
			if (k > j && it.type === "tag" && (dir === "INTERACTIVE" || dir === "PAGE_BOUNDARY" || dir === "CONTAINER_CLOSE")) break;
			if (isMedia(it) || (isLink(it) && !btnRe.test(words(it)))) return false;
		}
		return true;
	};

	static #redPhaseDelimiter(it, run) {
		const fp = DataService.Data.EmitTemplates?.body_region?.fundamentals_panels?.phase_text;
		if (!fp) return false;
		if (typeof process !== "undefined" && process.env && process.env.FUNDPHASE_OFF) return false;
		if (!/(^|\s)fundamentals(\s|$)/.test(run?.resolvedRules?.body_class || "")) return false;
		if (run?.resolvedRules?.page_model !== "single-file") return false;
		if (!(it.parse?.class === "noise" || it.parse?.class === "instruction")) return false;
		const folded = (it.parse?.folded ?? "").trim();
		const rd = fp.red_delimiter;
		if (rd && rd.enabled !== false && rd.scanner_hard_terminator !== false
			&& !(typeof process !== "undefined" && process.env && process.env.FUNPANRED_OFF)
			&& new RegExp(ContentConverter.PhaseLinePattern(fp), "i").test(folded)) return true;
		const br = fp.bracketed_delimiter;
		if (br && br.enabled !== false && br.scanner_hard_terminator !== false && br.opener_pattern
			&& !(typeof process !== "undefined" && process.env && process.env.FUNPANBRACKET_OFF)
			&& new RegExp(br.opener_pattern, "i").test(folded)) return true;
		// The MXFUN code-content phase marker (`[MXFUN402 Content - PHASE 4]`) is a hard
		// terminator too: without it a widget open at the end of Phase 3 would swallow the
		// Phase 4 marker as a member and the fourth panel would never open (MXFUN02). Same gate as the
		// two forms above. Data fundamentals_panels.phase_text.code_content_delimiter; env CODEPHASE_OFF.
		const cc = fp.code_content_delimiter;
		if (cc && cc.enabled !== false && cc.scanner_hard_terminator !== false && cc.marker_pattern
			&& !(typeof process !== "undefined" && process.env && process.env[cc.env || "CODEPHASE_OFF"])
			&& new RegExp(cc.marker_pattern, "i").test(folded)) return true;
		return false;
	};

	/**
	 * ACCORDION-AS-PHASES: which suppressed FORM is this item, or null when this behaviour isn't
	 * gated on for the current module? Some modules author their whole lesson as ONE [Accordion]
	 * widget with numbered [Accordion N] panels — but the FINISHED page presents those panels as
	 * fundamentals "phases" chrome (a phases nav + one panel per phase), never as a built accordion
	 * widget. The tricky part: these accordion tags are normally CONSUMED into a widget bundle by
	 * the scanner (unlike the other phase-delimiter shapes above, which are always left unconsumed),
	 * so the scanner must be told NOT to bundle them at all on a gated module.
	 * Gate = data flag + env + fundamentals body_class + single-file page + a registry row (see
	 * #accordionPhaseRow) restricting this to specific module families — because numbered
	 * [Accordion N] is ALSO the ordinary, standard way many OTHER (non-fundamentals) modules author
	 * a genuine, real accordion widget, so this suppression must never fire for those.
	 * Returns one of three forms: "break" = a numbered invocation, i.e. a PHASE BOUNDARY (a later
	 * pre-pass turns it into a phase-break marker; it's also treated as a HARD member-walk
	 * terminator here so no other widget bundle can swallow it), "noop" = the bare [accordion]
	 * opener with no number (a later pre-pass simply consumes and discards it), "dissolve" = any
	 * other accordion-primary form, such as the writer's own "[link to this section of the
	 * accordion menu]" cross-link — left unconsumed so a later pre-pass can dissolve it back into
	 * ordinary prose (re-exposing its blackAfter text). Data
	 * fundamentals_panels.phase_text.accordion_delimiter; env FUNPANACC_OFF
	 * (FUNDPHASE_OFF reverts the whole phase-text machinery, not just this suppression).
	 *
	 * @param {Object} it - a page item (item.type, item.parse)
	 * @param {ConversionRun} run - for resolvedRules.body_class / page_model / moduleCode
	 * @returns {"break"|"noop"|"dissolve"|null}
	 */
	/**
	 * Is this INTERACTIVE invocation actually the MTK bilingual template's
	 * "[Content for DROP DOWN MENU]" module-menu marker (the
	 * PNR101/102/104 family)? The marker resolves to the "dropdown" widget tag,
	 * but it introduces the module MENU table, not a widget: a bundle opened
	 * here would capture that table into a placeholder and the menu would never
	 * be built. Gated to bilingual (reoTranslate / TRR / PNR-prefix) modules
	 * whose opener is DIRECTLY followed by a TABLE item (the PNR shape) — a
	 * real "[dropdown]" widget on any other module, and the paragraph-form
	 * TRR203/TRR301 siblings (their menu content is loose paragraphs, not a
	 * table), are completely unaffected.
	 * Data: elements.dual_language.dropdown_menu. Env toggle: REODROPMENU_OFF.
	 *
	 * @param {Object[]} items - the page's item stream
	 * @param {number} i - index of the tag item (primary directive INTERACTIVE)
	 * @param {ConversionRun} run - module identity + resolved rules
	 * @returns {boolean} true = suppress (not a widget; leave unconsumed)
	 */
	static #dropdownMenuMarker(items, i, run) {
		const dl = DataService.Data.EmitTemplates?.elements?.dual_language;
		const cfg = dl?.dropdown_menu;
		if (!cfg || cfg.enabled === false || dl.enabled === false) return false;
		if (typeof process !== "undefined" && process.env && process.env.REODROPMENU_OFF) return false;
		if (items[i + 1]?.type !== "table") return false;   // the PNR table shape only
		const _mtkArm = dl.use_mtk_flag === true
			|| !!(typeof process !== "undefined" && process.env && process.env.MTKREO_OFF);
		const reo = /reoTranslate/i.test(run?.resolvedRules?.body_class || "")
			|| (_mtkArm && !!run?.mtkFlag)
			|| (dl.code_prefixes || []).some((p) =>
				String(run?.moduleCode || "").toUpperCase().startsWith(String(p).toUpperCase()));
		if (!reo) return false;
		return new RegExp(cfg.opener_pattern ?? "^\\[content for drop[ -]?down menu\\]$", "i")
			.test((items[i].parse?.folded ?? "").trim());
	};

	/**
	 * THE BARE NUMBERED SERIES OPENER.
	 *
	 * Decide whether the item at `i` — a SUBTAG such as `[Tab 1]` or `[Slide 1]`, which can
	 * never open a widget on its own — is in fact the start of a numbered series the writer
	 * meant as a whole widget and simply never named. The tabs and carousel builders cannot
	 * help when no bundle is created for them to read, and creating that bundle is the only
	 * thing this predicate does.
	 *
	 * FOUR FENCES (see the data block's `_note`):
	 *
	 *   1. CLEAN NUMBERED FORM. The marker must have parsed as a clean numbered tag (`how` in
	 *      clean_hows) AND carry a numeric number. `[New tab]`, `[Tab Nav]`,
	 *      `[Tab layout]`, `[Template tab here]` and every other prose form parse as
	 *      `how:"embedded"` with no number, so the fundamentals-panel and choice-page marker
	 *      families are excluded BY CONSTRUCTION rather than by a word list.
	 *   2. CONTENT BETWEEN THE PANES (`min_gap`). This is the load-bearing one. The BLL and
	 *      CED INQUIRY families declare `[Tab 1]…[Tab 6]` as a CONTIGUOUS crumb list naming
	 *      the module's pages, and the inquiry panel builders already turn those into correct
	 *      inquiry panels. Such crumb lists have gaps of exactly 1 between consecutive
	 *      markers; the pages whose gold builds a real tab strip have gaps of 3 or more. A tab
	 *      strip has content in its panes; a crumb list does not.
	 *   3. NO OPENER ALREADY ON THE PAGE. If any INTERACTIVE invocation of the partner widget
	 *      exists anywhere on this page, the markers escaping it is a capture or builder
	 *      question — the tabs and carousel builders own those — not a gathering one.
	 *   4. A LABEL IS NEVER INVENTED (tabs only). Every marker must carry its own trailing
	 *      text within `label_max_words`. MXDI201-9.0's markers carry whole PARAGRAPHS and its
	 *      human developer invented four short names instead; TWHA901/906 and TWHK903 carry
	 *      none at all. A SLIDE needs no label — captions are optional and some of the gold's
	 *      slides carry no media either — so a slide's content is simply whatever follows its
	 *      marker.
	 *
	 * @param {Object[]} items - the page's item stream
	 * @param {number} i - index of the candidate first marker
	 * @returns {{widget:string, opener_tag:string, family:string, count:number}|null}
	 *   the resolved widget when the series qualifies, else null (the item is skipped, so
	 *   every page that does not qualify is unaffected by construction)
	 */
	static #bareSeriesOpener(items, i) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.bare_series_opener;
		if (!cfg || cfg.enabled === false) return null;
		const it = items[i];
		if (!it || it.type !== "tag" || it.consumedBy !== undefined) return null;
		// a numbered marker riding on a heading («[Tab 1] [H4] Future pathways») counts as its family's marker
		// (data bare_series_opener.riding_marker; env TABRIDEOPEN_OFF)
		const ride = cfg.riding_marker;
		const rideRe = ride && ride.enabled !== false && ride.primary_pattern
			&& !(typeof process !== "undefined" && process.env && process.env[ride.env || "TABRIDEOPEN_OFF"]) ? new RegExp(ride.primary_pattern, "i") : null;
		const serial = (m) => {
			const p = m?.parse?.primary;
			if (!p) return null;
			if ((cfg.families ?? {})[p.tag]) return { tag: p.tag, how: p.how, raw: (m.parse.numbers ?? [])[0] };
			if (rideRe && rideRe.test(String(p.tag))) {
				const t = (m.parse.tags ?? []).find((x) => (ride.families ?? []).includes(x.tag));
				if (t) return { tag: t.tag, how: t.how, raw: (String(t.fragment ?? "").match(/\d+/) ?? [])[0] };
			}
			return null;
		};
		const prim = serial(it);
		if (!prim) return null;
		const fam = (cfg.families ?? {})[prim.tag];
		if (!fam) return null;
		if (fam.env && typeof process !== "undefined" && process.env && process.env[fam.env]) return null;

		const cleanHows = cfg.clean_hows ?? ["exact", "denumbered", "denumbered_head"];
		const minGap = cfg.min_gap ?? 2;
		const minMembers = cfg.min_members ?? 2;
		const numOf = (m) => {
			if (!m || m.type !== "tag" || m.consumedBy !== undefined) return null;
			const p = serial(m);
			if (!p || p.tag !== prim.tag) return null;
			if (!cleanHows.includes(String(p.how ?? ""))) return null;
			const raw = p.raw;
			const n = parseInt(raw, 10);
			return (/^\d+$/.test(String(raw ?? "")) && Number.isFinite(n)) ? n : null;
		};
		// FENCE 1 — this item must itself be a clean numbered marker.
		const first = numOf(it);
		if (first === null) return null;

		// FENCE 3 — an INTERACTIVE invocation of the partner widget anywhere on the page.
		for (const m of items) {
			if (!m || m.type !== "tag") continue;
			const p = m.parse?.primary;
			if (!p || p.directive !== "INTERACTIVE") continue;
			const wt = (DataService.Data.TagLexicon?.tags?.[p.tag] || {}).widget_types || [];
			if (p.tag === fam.opener_tag || wt.includes(fam.widget)) return null;
		}

		// The RISING run starting here, gathered over the clean numbered markers only.
		const label = (m) => {
			const tail = String(m.blackAfter ?? "").trim();
			if (tail) return tail;
			const mm = /\][ \t]*(\S.*)$/.exec(String(m.text ?? "").trim());
			return mm ? mm[1].trim() : "";
		};
		// The CONSECUTIVE run starting here. Consecutive, not merely rising: a gap in the
		// writer's own numbering means a marker the walk could not read, so the series is not
		// fully understood and building from it would be a guess. ANZH105-6.0 is the live
		// case — its second series reads [Slide 1] … [Slide 3] because the middle marker was
		// typed as "[Slide 2] [H4]" and resolves to the heading tag instead; capturing 1 and 3
		// would sweep in an "[H4] New Zealand Māori" whose heading the widget walk then drops.
		// Requiring 1,2,3… leaves that series as ordinary content.
		const consecutive = cfg.require_consecutive !== false;
		const run = [{ idx: i, n: first, item: it }];
		for (let j = i + 1; j < items.length; j++) {
			const n = numOf(items[j]);
			if (n === null) continue;
			const prev = run[run.length - 1].n;
			if (consecutive ? (n !== prev + 1) : (n <= prev)) break;   // series ended
			run.push({ idx: j, n, item: items[j] });
		}
		if (run.length < minMembers) return null;

		// FENCE 2 — real content between every consecutive pair.
		for (let k = 0; k + 1 < run.length; k++) {
			if (run[k + 1].idx - run[k].idx < minGap) return null;
		}
		// FENCE 4 — a label on every marker, never invented, never a paragraph.
		if (fam.require_label) {
			const maxW = fam.label_max_words ?? 6;
			for (const r of run) {
				const l = label(r.item).replace(/\*+/g, "").trim();
				if (!l) return null;
				if (l.split(/\s+/).length > maxW) return null;
			}
		}
		// a series riding on headings records the heading level and its last marker: a higher heading after it ends the set
		const rideLevel = (rideRe && rideRe.test(String(it.parse?.primary?.tag ?? ""))) ? parseInt(String(it.parse.primary.tag).slice(1), 10) : null;
		return {
			widget: fam.widget, opener_tag: fam.opener_tag, family: prim.tag,
			count: run.length, secondIndex: run[1].idx,
			rideLevel, lastIndex: run[run.length - 1].idx,
		};
	};

	static #accordionPhaseForm(it, run) {
		const acc = DataService.Data.EmitTemplates?.body_region?.fundamentals_panels?.phase_text?.accordion_delimiter;
		if (!acc || acc.enabled === false || acc.scanner_suppress === false) return null;
		if (typeof process !== "undefined" && process.env
			&& (process.env.FUNPANACC_OFF || process.env.FUNDPHASE_OFF)) return null;
		if (it.type !== "tag" || it.parse?.primary?.tag !== (acc.tag || "accordion")) return null;
		if (!/(^|\s)fundamentals(\s|$)/.test(run?.resolvedRules?.body_class || "")) return null;
		if (run?.resolvedRules?.page_model !== "single-file") return null;
		if (!InteractiveScanner.#accordionPhaseRow(acc, run)) return null;
		const folded = (it.parse?.folded ?? "").trim();
		if (new RegExp(acc.numbered_pattern || "^\\[accordion\\s+\\d+\\]$", "i").test(folded)) return "break";
		if (new RegExp(acc.bare_pattern || "^\\[accordion\\]$", "i").test(folded)) return "noop";
		return "dissolve";
	};

	/** The accordion_delimiter registry row for this run, or null. Looks the module up by its exact
	 *  code first (a per-module "series" override), then falls back to its subject+phase group — the
	 *  same two-tier lookup shape used elsewhere for per-family registry data. */
	static #accordionPhaseRow(acc, run) {
		const reg = acc.registry || {};
		if (reg.series && reg.series[run?.moduleCode]) return reg.series[run.moduleCode];
		const subj = (run?.moduleCode || "").match(/^[A-Za-z]+/)?.[0] || "";
		const rawPhase = run?.resolvedRules?.template_phase ?? "";
		const phase = DataService.Data.EmitTemplates.skeleton?.template_attr_map?.[rawPhase] ?? rawPhase;
		const lk = `${subj}|${phase}`.toLowerCase();
		const hit = Object.keys(reg.groups || {}).find((k) => k.toLowerCase() === lk);
		return hit ? reg.groups[hit] : null;
	};

	/** reoMode for a run (mirrors the scan-time flag) — used by #swallowMembers, which has no closure. */
	static #reoModeFor(run) {
		const cfg = DataService.Data.EmitTemplates?.elements?.dual_language;
		// The MTK house header is honoured as a bilingual signal only when data explicitly says
		// use_mtk_flag:true, or the env var MTKREO_OFF=1 turns the more permissive behaviour
		// on (see PageSplitter for why the header alone isn't trusted by default).
		const _mtkArm = (!!cfg && cfg.use_mtk_flag === true)
			|| !!(typeof process !== "undefined" && process.env && process.env.MTKREO_OFF);
		return !!cfg && cfg.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.REOTRANSLATE_OFF)
			&& (/reoTranslate/i.test(run?.resolvedRules?.body_class || "") || (_mtkArm && !!run?.mtkFlag)
				|| (cfg.code_prefixes || []).some((p) => String(run?.moduleCode || "").toUpperCase().startsWith(String(p).toUpperCase())));
	};

	/**
	 * TRUE when an ABSOLUTE-terminator item is really the writer's own [Title] for a
	 * HINT, so the member walk swallows it instead of stopping there.
	 *
	 * THE PROBLEM. `[Title]` resolves to primary tag `title bar` (SECTION_MARKER), which
	 * is in `terminators_absolute`. A writer who types the hint's title in its OWN
	 * paragraph would therefore end the walk before anything was captured, leaving the
	 * hint as an empty hand-off box; a writer who types it on the ADJACENT line keeps
	 * the title, because there the two tags merge into a single red span. Same widget,
	 * same intent, opposite outcome — a variation, and this rule handles it.
	 *
	 * THE FENCES (all four required, so a real page title bar is never stolen):
	 *   1. the bundle's type is in `types` (hint / hintSlider) — every other widget's
	 *      title-stop behaviour is untouched BY CONSTRUCTION;
	 *   2. the bundle has captured no CONTENT yet — every member so far is the widget's
	 *      own invocation (the opener is itself collected as a member), so the title must
	 *      immediately follow the invocation and this can never reach a later section;
	 *   3. the folded tag is exactly "[title]" — a genuine page bar folds to "[title bar]";
	 *   4. the blackAfter is non-empty and <= max_words (a hint title is short).
	 *
	 * @param {Object} bundle - the open bundle
	 * @param {Object} item   - the candidate terminator item
	 * @param {Object} p      - item.parse.primary
	 * @returns {boolean} true → swallow as a member; false → normal terminator handling
	 */
	// in a slide that has its own [Title], two things that read as a second paragraph are not one: a hover
	// definition typed inside the slide's paragraph, and the slide's first [Body] after a stray line under its picture
	static #titledSlideBody(bundle, item) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.slide_heading_member;
		if (!cfg || cfg.enabled === false || !(cfg.types ?? []).includes(bundle?.type)) return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "SLIDEHEADMEM_OFF"]) return false;
		const slide = [];
		for (let k = bundle.memberItems.length - 1; k >= 0; k--) {
			const m = bundle.memberItems[k];
			if (m.type === "tag" && (cfg.after_tags ?? []).includes(m.parse?.primary?.tag)) break;
			slide.push(m);
		}
		const typed = (f) => slide.some((m) => m.type === "tag" && String(m.parse?.folded ?? "").trim().toLowerCase() === f);
		if (!typed(String(cfg.folded ?? "[title]"))) return false;
		if (cfg.hover_pattern && new RegExp(cfg.hover_pattern, "iu").test(String(item?.parse?.folded ?? ""))) return true;
		return !typed("[body]");
	};

	static #slideHeadingMember(bundle, item) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.slide_heading_member;
		if (!cfg || cfg.enabled === false || !(cfg.types ?? []).includes(bundle?.type)) return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "SLIDEHEADMEM_OFF"]) return false;
		const last = [...(bundle.memberItems ?? [])].reverse().find((m) => m?.type === "tag");
		if (!(cfg.after_tags ?? []).includes(last?.parse?.primary?.tag)) return false;
		if (String(item?.parse?.folded ?? "").trim().toLowerCase() !== String(cfg.folded ?? "[title]")) return false;
		const black = String(item?.blackAfter ?? "").trim();
		return !!black && black.split(/\s+/).length <= (cfg.max_words ?? 14);
	};

	static #hintTitleMember(bundle, item, p) {
		if (typeof process !== "undefined" && process.env && process.env.HINTTITLE_OFF) return false;
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.hint_title_member;
		if (!cfg || cfg.enabled === false) return false;
		if (!(cfg.types ?? []).includes(bundle?.type)) return false;
		// "captured no content yet": the opener tag is itself collected as a member, so
		// allow the invocation(s) and nothing else — the title must sit directly after it.
		if ((bundle?.memberItems ?? []).some((m) => m?.parse?.primary?.directive !== "INTERACTIVE")) return false;
		if (String(item?.parse?.folded ?? "").trim().toLowerCase() !== String(cfg.folded ?? "[title]")) return false;
		const black = String(item?.blackAfter ?? "").trim();
		if (!black) return false;
		return black.split(/\s+/).length <= (cfg.max_words ?? 12);
	};

	/**
	 * The writer's NUMBERED [title N] PANEL DELIMITER (the CHFUN05 dialect).
	 *
	 * CHFUN05's writer delimits every accordion panel with "[title 1]", "[title 2]", …
	 * (a few of them misspelled "[tilte N]"), the panel's heading riding as the tag's
	 * black tail. "[title N]" resolves to primary tag `title bar` / SECTION_MARKER — an
	 * ABSOLUTE terminator — so without this rule the walk dies at each accordion's own
	 * first panel and captures NOTHING, while a section whose writer misspelled the word
	 * captures everything, because "[tilte N]" resolves to NO tag at all and nothing
	 * terminates. The gold builds every accordion and panel from exactly these markers.
	 * So: inside an accordion-family bundle, a numbered title marker is a MEMBER, not a
	 * terminator. The numbered form is a single-module dialect (CHFUN05), so the fence
	 * (numbered + an accordion-family walk) fires there alone; the UNNUMBERED [Title]
	 * stops of BLL266/OSBY401/SSFUN07 never match the pattern and keep terminating. The
	 * misspelling is a DATA-listed spelling alternation in the pattern, not a fuzzy
	 * matcher. Data member_rule.title_panel_member; env ACCTITLEMEM_OFF.
	 *
	 * @param {Object} bundle - the open bundle
	 * @param {Object} item   - the candidate terminator item
	 * @param {Object} p      - item.parse.primary
	 * @returns {boolean} true → swallow as a member; false → normal terminator handling
	 */
	static #titlePanelMember(bundle, item, p) {
		if (typeof process !== "undefined" && process.env && process.env.ACCTITLEMEM_OFF) return false;
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.title_panel_member;
		if (!cfg || cfg.enabled === false) return false;
		if (!(cfg.types ?? []).includes(bundle?.type)) return false;
		if (p?.tag !== "title bar") return false;
		return new RegExp(cfg.pattern ?? "^\\[\\s*ti(?:tle|lte)\\s+\\d+\\s*\\]$", "i")
			.test(String(item?.text ?? "").trim());
	};

	/**
	 * Is another NUMBERED [title N]/[tilte N] panel delimiter still AHEAD?
	 *
	 * The fence on the title-series section-break below: content between two title
	 * delimiters is the earlier panel's content (including its "[body] Watch the
	 * video…" + video table — the gold nests those INSIDE accContent), so the
	 * body-after-data-table section break must not fire between panels. Once no
	 * further title lies ahead, the series is over and the break semantics resume.
	 * Mirrors #panelDelimiterAhead, except the thing sought IS a SECTION_MARKER
	 * (title bar), so a title-bar item never stops the scan; the misspelled
	 * "[tilte N]" carries no primary at all, which is why the test is on the raw
	 * bracket text rather than the resolved tag.
	 *
	 * @param {Array} items - the page's item stream
	 * @param {number} from - index to start looking from
	 * @param {Object} cfg  - member_rule.title_panel_member
	 * @returns {boolean}
	 */
	/**
	 * The TITLE-SERIES capture decision, shared by the [body] site and the
	 * table branch of #swallowMembers. Null when the bundle is not in title-series mode
	 * (no captured numbered title member); "capture" while the current panel is still
	 * empty OR another numbered title
	 * lies ahead (in-panel content — the gold nests each panel's video INSIDE
	 * accContent); "break" when the last panel already has content and no title remains
	 * (the section resuming — the gold ships the trailing video OUTSIDE the widget).
	 * Data member_rule.title_panel_member (body_break/lookahead); env ACCTITLEMEM_OFF.
	 *
	 * @param {Object} bundle - the open bundle
	 * @param {Array} items - the page's item stream
	 * @param {number} j - the current walk index
	 * @returns {"capture"|"break"|null}
	 */
	static #titleSeriesDecision(bundle, items, j, item = null) {
		if (typeof process !== "undefined" && process.env && process.env.ACCTITLEMEM_OFF) return null;
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.title_panel_member;
		if (!cfg || cfg.enabled === false || cfg.body_break === false) return null;
		if (!(cfg.types ?? []).includes(bundle?.type)) return null;
		// a TABLE only enters the series decision when it is a MEDIA table (the #isMediaTable
		// predicate; single-cell form allowed) — a data/comparison table directly under
		// its [title N] IS the panel's content (CHFUN05's 要/会 comparison, gold-nested)
		// and must fall through to the ordinary capture.
		if (item && item.type === "table"
			&& !this.#isMediaTable(item.block, { min_cells: cfg.trailing_table_min_cells ?? 1 })) return null;
		const re = new RegExp(cfg.pattern ?? "^\\[\\s*ti(?:tle|lte)\\s+\\d+\\s*\\]$", "i");
		let lastTitle = -1;
		for (let q = (bundle.memberItems ?? []).length - 1; q >= 0; q--) {
			const mm = bundle.memberItems[q];
			if (mm?.type === "tag" && re.test(String(mm.text ?? "").trim())) { lastTitle = q; break; }
		}
		if (lastTitle < 0) return null;
		const panelHasContent = lastTitle < bundle.memberItems.length - 1;
		if (!panelHasContent || this.#titleAheadFence(items, j + 1, cfg)) return "capture";
		return "break";
	};

	static #titleAheadFence(items, from, cfg) {
		const re = new RegExp(cfg.pattern ?? "^\\[\\s*ti(?:tle|lte)\\s+\\d+\\s*\\]$", "i");
		const limit = Math.min(items.length, from + (cfg.lookahead ?? 25));
		for (let k = from; k < limit; k++) {
			const it = items[k];
			if (!it || it.consumedBy !== undefined) continue;
			if (it.type === "table" || it.type === "black") continue;
			if (it.type !== "tag") continue;
			if (re.test(String(it.text ?? "").trim())) return true;
			const pr = it.parse?.primary;
			if (!pr) continue;                                        // an unresolved span — read on
			if (pr.tag === "activity") return false;
			if (pr.directive === "INTERACTIVE") return false;         // a different widget starts
			if (pr.directive === "PAGE_BOUNDARY") return false;
			if (pr.directive === "SECTION_MARKER") return false;      // a REAL section marker ends the series
		}
		return false;
	};

	/**
	 * The bilingual activity NUMBER ("1A") carried in a table's "Activity NX:" / "Ngohe NX:" label
	 * row, or null. The number is digit(s) + a single letter followed by a colon (the writer's
	 * label form); ordinary prose mentioning "activity" without that digit+letter+colon shape never
	 * matches.
	 *
	 * @param {Object} block - a table block
	 * @returns {string|null}
	 */
	static #reoActivityNum(block) {
		const text = (block && block.text) || "";
		const m = /\b(?:activity|ngohe)\s*([0-9]+\s*[A-Za-z])\s*:/i.exec(text);
		return m ? m[1].replace(/\s+/g, "").toUpperCase() : null;
	};

	/**
	 * Is there another PANEL DELIMITER for THIS widget still ahead?
	 *
	 * The fence on the trailing-button section break: the break must only ever fire in
	 * the widget's TAIL, never between two panels (which would truncate a real
	 * multi-panel accordion and spill the rest into free body). Looks ahead over the
	 * unconsumed items for another tag of the bundle's OWN type, stopping at the first
	 * item that would end this widget anyway — a different widget's invocation, or a
	 * SECTION_MARKER / PAGE_BOUNDARY — and at `lookahead` items, so the scan can never
	 * see a later, unrelated accordion further down the page.
	 *
	 * @param {Array} items - the page's item stream
	 * @param {number} from - index to start looking from
	 * @param {Object} bundle - the open bundle
	 * @param {Object} cfg - member_rule.button_tail_terminates
	 * @returns {boolean} true when another panel delimiter for this widget lies ahead
	 */
	/**
	 * Is this member a GO-TO-JOURNAL button?
	 *
	 * The `buttons.go_journal` rule already owns that button at a widget's
	 * tail: `#goJournalTail` ships the templated <h4 class="goJournal"> after the
	 * widget while the raw text stays in the hand-off dump. Releasing the same button
	 * from the bundle would make the main loop render a SECOND, plain `div.button`
	 * beside that heading (a duplicate, as on HIS1006-12.0). So the trailing-button
	 * section break steps aside for it and leaves the go-journal machinery in charge.
	 * Uses the SAME two data patterns as that rule, so the two can never drift apart.
	 *
	 * @param {Object} item - the candidate [button] member
	 * @returns {boolean}
	 */
	static #isGoJournalButton(item) {
		const gj = DataService.Data.EmitTemplates.buttons?.go_journal;
		if (!gj || gj.enabled === false) return false;
		const strip = (s) => String(s ?? "")
			.replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\s+/g, " ").trim();
		const label = strip(item?.blackAfter ?? "");
		if (gj.label_match && new RegExp(gj.label_match, "i").test(label)) return true;
		const raw = strip(item?.text ?? "");
		return !!(gj.raw_match && new RegExp(gj.raw_match, "i").test(raw));
	};

	static #panelDelimiterAhead(items, from, bundle, cfg = {}) {
		const limit = Math.min(items.length, from + (cfg.lookahead ?? 12));
		for (let k = from; k < limit; k++) {
			const it = items[k];
			if (!it || it.consumedBy !== undefined) continue;
			if (it.type !== "tag") continue;
			const pr = it.parse?.primary;
			if (!pr) continue;
			if (pr.tag === bundle.canonTag || pr.tag === bundle.type) return true;   // another panel of ours
			// A widget whose panels are SUB-tags rather than same-type tags
			// (the flip card's [front]/[back]/[Card N]) needs those sub-tags recognised
			// as panel delimiters, or a button BETWEEN two cards would read as a tail
			// and truncate the deck. DATA-listed per type (panel_subtags_by_type);
			// EMPTY for every other type.
			if ((((cfg.panel_subtags_by_type ?? {})[bundle.type]) ?? []).includes(pr.tag)) return true;
			if (pr.directive === "INTERACTIVE") return false;                        // a different widget starts
			if (pr.directive === "SECTION_MARKER" || pr.directive === "PAGE_BOUNDARY") return false;
		}
		return false;
	};

	/**
	 * True when a captured table is a MEDIA TABLE (the CHFUN
	 * "[slideshow]" dialect): every non-empty cell carries an [image]/[video]
	 * red-span tag AND a URL (an optional [caption] tag + text may follow in
	 * the same cell), with at least `min_cells` such cells. Any other cell
	 * shape (a caption-only cell, a text cell, a tag-less URL grid) fails the
	 * test, so the rotate-banner / image|caption-table families never match.
	 *
	 * @param {Object} block - the table block
	 * @param {Object} cfg - member_rule.media_table_terminates
	 * @returns {boolean}
	 */
	static #isMediaTable(block, cfg = {}) {
		const rows = block?.rows ?? [];
		const tagRe = new RegExp(cfg.cell_tag_pattern ?? "\\[\\s*(image|video)\\s*\\]", "i");
		let n = 0;
		for (const r of rows) {
			if (!Array.isArray(r)) return false;
			for (const c of r) {
				const raw = String(c ?? "");
				if (!raw.trim()) continue;                       // empty cell — ignored
				if (!tagRe.test(raw)) return false;              // a non-media cell → not a media table
				if (!/https?:\/\//.test(raw)) return false;      // media tag without a URL → not clean
				n++;
			}
		}
		return n >= (cfg.min_cells ?? 2);
	};

	/**
	 * True when a captured table is a MEDIA|CAPTION table (as in
	 * OSSC401-1.0): every non-empty DATA ROW pairs exactly ONE media cell (an
	 * [image]/[video] red-span tag AND a URL) with one or more PROSE cells (real
	 * text, no media URL of their own). That is the writer's whole slideshow —
	 * one slide per row — so the member walk must END at the table instead of
	 * running on into the next section.
	 *
	 * The SIBLING of #isMediaTable, which requires EVERY cell to be a
	 * media cell and therefore fails this form the moment it meets the prose cell.
	 * `require_video` keeps the image|caption table families (owned by the
	 * #carouselImageTable capture) untouched.
	 *
	 * @param {Object} block - the table block
	 * @param {Object} cfg - member_rule.media_caption_table_terminates
	 * @returns {boolean}
	 */
	static #isMediaCaptionTable(block, cfg = {}) {
		const rows = block?.rows ?? [];
		const tagRe = new RegExp(cfg.media_tag_pattern ?? "\\[\\s*(image|video)\\s*\\]", "i");
		const urlRe = /https?:\/\/[^\s\]"<>]+/;
		let nRows = 0, sawVideo = false;
		for (const r of rows) {
			if (!Array.isArray(r)) return false;
			let media = 0, prose = 0;
			for (const c of r) {
				const raw = String(c ?? "");
				if (!raw.trim()) continue;                       // empty cell — ignored
				const kind = tagRe.exec(raw);
				const url = urlRe.exec(raw);
				if (kind && url) {
					media++;
					if (kind[1].toLowerCase() === "video") sawVideo = true;
					continue;
				}
				if (url) return false;                           // a bare/untagged media URL → not this form
				// a prose cell must carry real words once tags are stripped
				const words = raw.replace(/\[[^\]]*\]/g, " ").replace(/[\u{1f534}]/gu, " ").trim();
				if (!words) return false;                        // a bare marker cell → not this form
				prose++;
			}
			if (!media && !prose) continue;                      // a wholly empty row
			if (media !== 1 || prose < 1) return false;          // not a media|caption pair
			nRows++;
		}
		if ((cfg.require_video ?? true) && !sawVideo) return false;
		return nRows >= (cfg.min_rows ?? 2);
	};

	/** Next activity number on a collision: 1A → 1B; "1" → "1A". */
	static #nextActivityId(id) {
		const m = id.match(/^(.*?)([A-Za-z])$/);
		return m ? m[1] + String.fromCharCode(m[2].toUpperCase().charCodeAt(0) + 1) : id + "A";
	};

	/** Re-tags an id-carrying heading (`[H3] 1A Spot the place value`) as the
	 *  `[Activity 1A]` opener it is, in place. See ScanPage's call site and the data _doc
	 *  (opener_rule.id_heading_opener). Returns the number of items re-tagged. */
	/**
	 * The bracket-less red `Activity 4A` opener (see the ScanPage call site). Returns the count re-parsed.
	 */
	static #bareRedOpeners(items, normaliser, run, page, reoMode) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.bare_red_opener;
		if (!cfg || cfg.enabled === false || reoMode || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "BAREACT_OFF"]) return 0;
		const re = new RegExp(cfg.pattern ?? "^\\**\\s*activity\\s+(\\d{1,2}[a-z]?)\\s*\\**\\s*[:.]?\\s*$", "i");
		const strip = (s) => String(s ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\s+/g, " ").trim();
		// the number with its title, bracketed alone, or after a widget tag (bare_red_opener.more_forms; env BAREACTTITLE_OFF)
		const mf = cfg.more_forms, more = mf && mf.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[mf.env || "BAREACTTITLE_OFF"])
			? { titled: new RegExp(mf.titled, "iu"), first: new RegExp(mf.widget_first, "iu"), words: new RegExp(mf.widget_words, "i") } : null;
		let n = 0;
		const opened = [];
		for (const it of [...items]) {
			if (it.type !== "tag" || it.consumedBy !== undefined) continue;
			if (more) {
				const line = strip(it.text), bare = !it.parse?.primary && !(it.parse?.tags ?? []).length;
				const w = more.first.exec(line), t = !w && bare && !re.test(line) ? more.titled.exec(line) : null;
				const got = w && more.words.test(w[1]) ? { id: w[2], title: w[3], tail: ` [${w[1]}]` } : t ? { id: t[1], title: t[2], tail: "" } : null;
				const title = (got?.title ?? "").trim();
				if (got && (!title || (/^\p{Lu}/u.test(title) && title.split(/\s+/).length <= mf.title_max_words && !String(it.blackAfter ?? "").trim()))) {
					const id = got.id.toUpperCase(), parsed = normaliser.Parse(`[Activity ${id}]${got.tail} `);
					if ((parsed?.tags ?? []).some((x) => x.tag === "activity")) {
						it._bareRedOpener = { raw: it.text };
						it.text = `[Activity ${id}]${got.tail}`;
						it.parse = parsed;
						if (title) it.blackAfter = title;
						// «[Interactive activity] Drag and drop [Dev mix the pictures up …] [H2] Understanding body language / Activity 3A: …» (TWHA902):
						// the widget's name and the heading typed over the number are the box's own
						const back = items.slice(0, items.indexOf(it)).filter((x) => x.type !== "black" || String(x.text ?? "").trim()).slice(-2), hd = back[1], wt = back[0];
						if (t && mf.heading_tags?.includes(hd?.parse?.primary?.tag) && String(hd.blackAfter ?? "").trim() && wt?.type === "tag" && wt.consumedBy === undefined && wt.parse?.primary?.directive === "INTERACTIVE" && !String(wt.blackAfter ?? "").trim()) {
							const w0 = more.words.exec(strip(wt.text)), dev = /\[\s*(dev\b[^\]]*)\]/i.exec(strip(wt.text));
							if (w0) {
								it.text = `[Activity ${id}] [${w0[0]}]`;
								it.parse = normaliser.Parse(it.text + " ");
								it.blackAfter = hd.blackAfter;
								items.splice(items.indexOf(hd), 1);
								if (dev) { wt.text = dev[1]; wt.parse = normaliser.Parse(dev[1]); } else items.splice(items.indexOf(wt), 1);
							}
						}
						// a pick-the-answer task no builder knows keeps its request where it stands (more_forms.keep_request)
						if (w && mf.keep_request && new RegExp(mf.keep_request, "i").test(w[1])) items.splice(items.indexOf(it) + 1, 0, { ...it, text: `[${w[1]}]`, blackAfter: "", parse: normaliser.Parse(`[${w[1]}] `), _bareRedOpener: undefined });
						if (w) it._widgetFirst = true;
						opened.push(it);
						n++;
						continue;
					}
				}
			}
			if (it.parse?.primary) continue;
			if ((it.parse?.tags ?? []).length) continue;                 // a span that resolved any tag is not a bare line
			const m = strip(it.text).match(re);
			if (!m) continue;
			const id = m[1].toUpperCase();
			const parsed = normaliser.Parse(`[Activity ${id}] `);
			if (!parsed || parsed.primary?.tag !== "activity") continue;
			it._bareRedOpener = { raw: it.text };
			it.text = `[Activity ${id}]`;
			it.parse = parsed;
			n++;
		}
		// such a box ends where the lesson's next heading, or a table of the next activities, comes after its own table
		for (const it of opened) {
			let table = false;
			for (let i = items.indexOf(it) + 1; i < items.length; i++) {
				const x = items[i], p = x.parse?.primary;
				if (p?.tag === "activity" || p?.directive === "PAGE_BOUNDARY" || (p?.directive === "CONTAINER_CLOSE" && /activity/.test(p.tag ?? ""))) break;
				const isT = x.type === "table";
				if (table && ((it._widgetFirst && mf.keep_request && x.type === "tag" && p?.tag === "body" && String(x.blackAfter ?? "").trim()) || (x.type === "tag" && mf.heading_tags?.includes(p?.tag) && String(x.blackAfter ?? "").trim()) || (isT && /activity\s+\d{1,2}[a-z]\s*:/i.test(JSON.stringify((x.block?.rows ?? [])[0] ?? ""))))) { this.#endActivityBefore(items, i, normaliser); break; }
				if (isT) table = true;
			}
		}
		if (n && run && typeof run.AddNote === "function") {
			run.AddNote("info", "InteractiveScanner",
				`Page ${page?.lessonLabel ?? "?"}: ${n} bracket-less red "Activity N" line(s) re-parsed as [Activity N] openers (opener_rule.bare_red_opener).`);
		}
		return n;
	};

	/** A merged-item tag line whose words are an activity number and a title («[Merged Item] 6EOther countries»), followed
	 *  within a few items by the opener of that number, titles that box: the opener takes the title (number dropped) and
	 *  the line prints nothing. Returns the count. Data opener_rule.merged_id_title; env MERGEDIDTITLE_OFF. */
	static #mergedIdTitles(items, run, page, reoMode) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.merged_id_title;
		if (!cfg || cfg.enabled === false || reoMode) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "MERGEDIDTITLE_OFF"]) return 0;
		const tagRe = new RegExp(cfg.tag_pattern ?? "\\bmerged?\\s+items?\\b", "i");
		const idRe = new RegExp(cfg.id_title_pattern ?? "^\\**\\s*(\\d{1,2}[A-Z])\\s*([A-Z][^\\n]{1,80}?)\\s*\\**\\s*$");
		const win = cfg.window ?? 3;
		let n = 0;
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (it.type !== "tag" || it.consumedBy !== undefined || !tagRe.test(String(it.text ?? ""))) continue;
			if (it.parse?.primary?.directive === "CONTAINER_OPEN") continue;
			const tail = String(it.blackAfter ?? "").replace(/\s+/g, " ").trim();
			const m = tail.match(idRe);
			if (!m) continue;
			const id = m[1].toUpperCase(), title = m[2].replace(/\*/g, "").trim();
			for (let k = i + 1, seen = 0; k < items.length && seen <= win; k++) {
				const x = items[k];
				if (x.type === "black" && !String(x.text ?? "").trim()) continue;
				seen++;
				const p = x.parse?.primary;
				if (x.type === "tag" && p?.tag === "activity" && p.directive === "CONTAINER_OPEN") {
					if ((x.parse.numbers ?? []).some((v) => String(v).toUpperCase() === id) && !String(x._embeddedTitle ?? "").trim()) {
						x._embeddedTitle = title;
						it._mergedIdTitle = { raw: tail, id };
						it.blackAfter = "";
						n++;
					}
					break;
				}
			}
		}
		if (n && run && typeof run.AddNote === "function")
			run.AddNote("info", "InteractiveScanner", `Page ${page?.lessonLabel ?? "?"}: ${n} merged-item number-and-title line(s) made the title of the box they name (opener_rule.merged_id_title).`);
		return n;
	};

	/**
	 * AN ACCORDION ASKED FOR BY COUNT. «[create 3 accordions]» is an instruction the tag reader does not take for a
	 * widget; the published pages build an accordion whose panels are the next N sections. The request is re-tagged in
	 * place as the bare «[accordion]» opener and each of the next N section titles as «[accordion k]» with the title as
	 * its tail, so the accordion's own capture and builder do the rest. A section title is the kind the first non-blank
	 * line after the request is: a heading tag (later ones of the same level), or a short whole-bold black line (its
	 * leading number kept). All N must be found before a widget / container / page tag or a higher heading, else the
	 * page is left as it is. Data: BoundaryBank._meta.opener_rule.count_led_accordion   Env: ACCCOUNTLED_OFF
	 */
	static #countLedAccordions(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.count_led_accordion;
		if (!cfg || cfg.enabled === false || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "ACCCOUNTLED_OFF"]) return 0;
		const reqRe = new RegExp(cfg.pattern ?? "^\\[\\s*create\\s+(\\d{1,2})\\s+accordions?\\s*\\]$", "i");
		const hTags = (cfg.heading_tags ?? ["h2", "h3", "h4", "h5"]).map((t) => String(t).toLowerCase());
		const maxWords = cfg.bold_line_max_words ?? 12;
		const clean = (s) => String(s ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/\s+/g, " ").trim();
		const boldTitle = (x) => {
			if (!x || x.type !== "black") return null;
			const s = String(x.text ?? "").trim();
			if (!s.includes("**")) return null;
			const rest = s.replace(/\*\*[^*]*\*\*/g, "").replace(/^\s*\d{1,2}\s*[.)]?\s*/, "").replace(/[\s.:]/g, "");
			if (rest) return null;
			const t = s.replace(/\*\*/g, "").replace(/\s+/g, " ").replace(/^(\d{1,2}[.)])(?=\S)/, "$1 ").trim();
			return t && t.split(/\s+/).length <= maxWords ? t : null;
		};
		const headLevel = (x) => {
			if (!x || x.type !== "tag") return null;
			const p = x.parse?.primary;
			if (!p || p.directive !== "ELEMENT") return null;
			const t = String(p.tag || "").toLowerCase();
			return hTags.includes(t) ? t : null;
		};
		let n = 0;
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (it.type !== "tag" || it.consumedBy !== undefined || it.parse?.primary) continue;
			const m = clean(it.text).match(reqRe);
			if (!m) continue;
			const want = parseInt(m[1], 10);
			if (!(want >= 2)) continue;
			let kind = null, level = null;
			const heads = [];
			for (let k = i + 1; k < Math.min(items.length, i + 1 + (cfg.max_items ?? 80)) && heads.length < want; k++) {
				const x = items[k];
				if (x.consumedBy !== undefined) break;
				if (x.type === "black" && !String(x.text ?? "").trim()) continue;
				const lv = headLevel(x);
				if (!kind) {
					if (lv) { kind = "heading"; level = lv; }
					else if (boldTitle(x)) kind = "bold";
					else break;
				}
				if (kind === "heading" && lv) {
					if (lv === level) {
						const t = String(x.blackAfter ?? "").replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
						if (!t) break;
						heads.push({ k, title: t });
						continue;
					}
					if (lv < level) break;   // a higher heading ends the run
					continue;
				}
				if (kind === "bold" && lv) break;
				if (x.type === "tag") {
					const d = x.parse?.primary?.directive;
					if (d === "INTERACTIVE" || d === "CONTAINER_OPEN" || d === "CONTAINER_CLOSE" || d === "PAGE_BOUNDARY" || d === "SECTION_MARKER") break;
					continue;
				}
				if (kind === "bold") { const t = boldTitle(x); if (t) heads.push({ k, title: t }); }
			}
			if (heads.length !== want) continue;
			// CLEAN PANELS ONLY (clean_panels_only): a writer's note, instruction or merged-item marker inside the panels is
			// read by the accordion's panel walk as a note it does not show, and the black words after it go with it — such a
			// run is left as it is (the page keeps every line). The span checked runs to the last panel's end found below.
			const unclean = (x) => x && x.type === "tag" && (!x.parse?.primary || x.parse?.class === "instruction" || x.parse?.class === "noise"
				|| x.parse?.instructionFragment || (cfg.unclean_tags ?? ["data marker"]).includes(String(x.parse?.primary?.tag || "").toLowerCase()));
			let dirty = false;
			for (let k = heads[0].k + 1; k < heads[heads.length - 1].k && !dirty; k++) dirty = unclean(items[k]);
			if (!dirty) {
				const allowedT = new Set((cfg.panel_tags ?? ["body", "image", "video", "external link", "link", "data marker"]).map((t) => String(t).toLowerCase()));
				for (let k = heads[heads.length - 1].k + 1; k < Math.min(items.length, heads[heads.length - 1].k + 1 + (cfg.max_items ?? 80)); k++) {
					const x = items[k];
					if (x.consumedBy !== undefined || x.type !== "tag") { if (x.consumedBy !== undefined) break; continue; }
					const p = x.parse?.primary, lv = headLevel(x);
					const inPanel = lv ? (kind === "heading" && lv > level)
						: !!p && (p.directive === "INLINE" || ((p.directive === "ELEMENT" || p.directive === "SUBTAG") && allowedT.has(String(p.tag || "").toLowerCase())));
					if (!inPanel) break;
					if (unclean(x)) { dirty = true; break; }
				}
			}
			if (dirty && cfg.clean_panels_only !== false) {
				run?.AddNote?.("info", "InteractiveScanner", `«${clean(it.text)}»: left as it is — a note or merged-item marker inside its panels would be lost (count_led_accordion.clean_panels_only).`);
				continue;
			}
			const op = normaliser.Parse("[accordion] ");
			if (op?.primary?.tag !== "accordion") continue;
			const parsed = heads.map((_, j) => normaliser.Parse(`[accordion ${j + 1}] `));
			if (parsed.some((p) => p?.primary?.tag !== "accordion")) continue;
			it._countLed = { raw: it.text };
			it.text = "[accordion]";
			it.parse = op;
			it.blackAfter = "";
			heads.forEach((h, j) => {
				const x = items[h.k];
				items[h.k] = { type: "tag", text: `[accordion ${j + 1}]`, parse: parsed[j], blackAfter: h.title, block: x.block, _countLed: { raw: x.text } };
			});
			// THE LAST PANEL'S END: after the last title, the first tag that is not a panel's own content (panel_tags: text,
			// picture, video, link …; in the heading form a lower heading too) — a heading of the title's level or higher, an
			// instruction, a widget, a box — ends the accordion: an «[end accordion]» closer is put before it
			if (cfg.close_last_panel !== false) {
				const allowed = new Set((cfg.panel_tags ?? ["body", "image", "video", "external link", "link", "data marker"]).map((t) => String(t).toLowerCase()));
				const last = heads[heads.length - 1].k;
				for (let k = last + 1; k < Math.min(items.length, last + 1 + (cfg.max_items ?? 80)); k++) {
					const x = items[k];
					if (x.consumedBy !== undefined) break;
					if (x.type !== "tag") continue;
					const p = x.parse?.primary;
					const lv = headLevel(x);
					const inPanel = lv ? (kind === "heading" && lv > level)
						: !!p && (p.directive === "INLINE" || ((p.directive === "ELEMENT" || p.directive === "SUBTAG") && allowed.has(String(p.tag || "").toLowerCase())));
					if (inPanel) continue;
					if (p?.directive !== "CONTAINER_CLOSE") {
						const cl = normaliser.Parse("[end accordion] ");
						if (cl?.primary?.directive === "CONTAINER_CLOSE") items.splice(k, 0, { type: "tag", text: "[end accordion]", parse: cl, blackAfter: "", block: x.block, _countLed: { close: true } });
					}
					break;
				}
			}
			run?.AddNote?.("info", "InteractiveScanner", `«${clean(it._countLed.raw)}»: an accordion of ${want} panels, «${heads.map((h) => h.title).join("», «")}» (count_led_accordion).`);
			n++;
		}
		return n;
	}

	/**
	 * AN ACCORDION TYPED AS A TABLE OF NUMBERED CELLS: «[Accordion]» then a table whose every cell opens with a numbered
	 * accordion tag — a whole panel in one cell («[Accordion 1] Title / [Body] …») or a title cell and a text cell
	 * («[accordion 1] / Title ║ [accordion text 1] / …», in rows or columns). The table is replaced by «[accordion N] title»
	 * items, each followed by its cell's lines as their own items, and an «[end accordion]» after the last panel.
	 * Data opener_rule.table_cell_accordion; env ACCTABLECELL_OFF.
	 */
	/** «[Body] [H3] text»: a tag line of a body tag then a heading tag is read as body text (opener_rule.body_then_heading_tag; env BODYTHENHEAD_OFF). */
	static #bodyThenHeadingTags(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.body_then_heading_tag;
		if (!cfg || cfg.enabled === false || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "BODYTHENHEAD_OFF"]) return 0;
		const re = new RegExp(cfg.pattern, "i");
		const cl = (x) => String(x?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/\s+/g, " ").trim();
		const headRe = /^h[1-6]$/i;
		let n = 0;
		for (let i = 0; i < items.length; i++) {
			let it = items[i];
			if (it.type !== "tag" || it.consumedBy !== undefined) continue;
			let s = cl(it);
			// the two tags in two red runs: «[Body]» (nothing after it) then «[H3] text» on the same line
			const nx = items[i + 1];
			if (!re.test(s) && String(it.parse?.primary?.tag || "").toLowerCase() === "body" && !String(it.blackAfter ?? "").trim()
				&& nx?.type === "tag" && nx.consumedBy === undefined && headRe.test(String(nx.parse?.primary?.tag || "")) && nx.block === it.block
				&& re.test(s + " " + cl(nx))) { s = s + " " + cl(nx); it = nx; i++; }
			else if (!re.test(s)) continue;
			const p = normaliser.Parse(cfg.as ?? "[body] ");
			if (!p?.primary) continue;
			it.parse = p;
			run?.AddNote?.("info", "InteractiveScanner", `«${s}» read as body text: the writer's first tag (body_then_heading_tag).`);
			n++;
		}
		return n;
	}

	/** «Drag and drop the term to match its example.» over a filled-in table is the request itself (opener_rule.worded_drag; env WORDEDDRAG_OFF). */
	static #wordedDrag(items, normaliser, run) {
		const c = DataService.Data.BoundaryBank?._meta?.opener_rule?.worded_drag;
		if (!c || c.enabled === false || !normaliser || (typeof process !== "undefined" && process.env && process.env[c.env ?? "WORDEDDRAG_OFF"])) return;
		const cl = (x) => String(x ?? "").replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, " ").replace(/\*\*|__/g, "").replace(/\s+/g, " ").trim(), re = (k) => new RegExp(c[k], "iu");
		const said = (x) => cl(x?.type === "tag" ? x.blackAfter : x?.text), asks = (x) => x?.type === "tag" && (x.parse?.primary?.directive === "INTERACTIVE" || re("own_tag").test(cl(x.text))), tag = (x) => String(x?.type === "tag" ? x.parse?.primary?.tag ?? "" : "");
		const grid = (y) => (items[y].block?.rows ?? []).map((r) => (r ?? []).map((x) => cl(typeof x === "string" ? x : x?.text)));
		const filled = (y) => { const rows = grid(y), body = rows.slice(1).flat(); return rows.length > 1 && (rows[0] ?? []).length > 1 && body.filter(Boolean).length >= body.length * c.filled; };
		// its first row names the columns and every answer stands under or beside its own; any other table goes to the hand-off box
		const ready = (y) => {
			const raw = (items[y].block?.rows ?? []).map((r) => (r ?? []).map((x) => String((typeof x === "string" ? x : x?.text) ?? "").trim())), g = grid(y), marked = (x) => /^(?:\*\*|__)[\s\S]*(?:\*\*|__)$/.test(x) || /\[RED TEXT\]/.test(x);
			const names = g[0].every((x, n) => x && !/\n|\s\/\s/.test(raw[0][n]) && x.split(" ").length <= c.name_words && !/[.?!]$/.test(x) && (marked(raw[0][n]) || x.split(" ").length <= 2));
			if (!names || raw.slice(1).some((r) => r.length > 1 && r.every((x) => /^\*\*[^*]+\*\*$/.test(x)))) return false;
			const pics = (n) => raw.slice(1).every((r) => /\[image\]|istockphoto|\[IMAGE:/i.test(r[n] ?? ""));
			if (g[0].length === 2 && (pics(0) !== pics(1) || (g.slice(1).some((r) => !r[0]) && g.slice(1).some((r) => !r[1])))) return false;
			return g[0].every((x, n) => { const col = g.slice(1).map((r) => !!r[n]); return col[0] && !col.some((v, q) => v && q && !col[q - 1]); });   // a gap inside a column is a blank to fill
		};
		for (let i = 0; i < items.length; i++) {
			if (items[i].type === "table" || items[i].consumedBy !== undefined || !re("line").test(said(items[i])) || re("not_line").test(said(items[i]))) continue;
			let at = i + 1;
			while (at < items.length && at - i <= c.table_within && items[at].type !== "table" && !asks(items[at]) && !re("stops").test(tag(items[at]))) at++;
			if (items[at]?.type !== "table" || items[at].consumedBy !== undefined || (items[at + 1]?.type === "tag" && re("answers_after").test(cl(items[at + 1].text)))) continue;
			// a widget asked for just above, or in the line's own tag, reads the table itself
			let k = i, seen = false;
			for (; k >= 0 && i - k <= c.look_back; k--) { if (k < i && !cl(items[k].text).startsWith("[") && cl(items[k].text).length > 60) continue; if (asks(items[k]) || (k < i && items[k].type === "table")) { seen = asks(items[k]); break; } if (k < i && /^(?:lesson|end[ _]page|page|h[12]|end[ _]activity)$/.test(tag(items[k]))) break; }
			// the request typed over the line with nothing beside it («[Drag and drop] The words are in their correct columns.»): it goes down to its table
			if (seen && k < i && c.tag_above !== false && !/^\W*\[\s*drag\b[^\]]*\]\W*$/i.test(cl(items[k].text)) && items[k].consumedBy === undefined && !said(items[k]) && re("own_tag").test(cl(items[k].text)) && tag(items[i]) && filled(at) && ready(at) && !grid(at).flat().some((x) => /\[\s*correct\b/i.test(x))) {
				const [t] = items.splice(k, 1);
				items.splice(at - 1, 0, t);
				t._saidAbove = said(items[i - 1]);
				run?.AddNote?.("info", "InteractiveScanner", "«" + cl(t.text).slice(0, 60) + "» stood over the line that explains it: read straight above its table (worded_drag).");
				i = at;
				continue;
			}
			if (seen || !filled(at) || grid(at).flat().some((x) => re("own_tag").test(x) || /\[\s*correct\b/i.test(x))) continue;   // …or in the table itself, whose answers may be marked «[correct]»
			// …or typed after it, before the next activity or heading
			const next = items.slice(at + 1, at + 1 + c.table_within), stop = next.findIndex((x) => re("stops").test(tag(x)));
			if ((stop < 0 ? next : next.slice(0, stop)).some((x) => asks(x) && re("tag_after").test(cl(x.text)))) continue;
			// …or the activity's own tag says it («[Activity 5A – self auto mark]»), or the answers stand in a second table
			const own = items.slice(Math.max(0, i - c.look_back), i + 1).reverse().find((x) => tag(x) === "activity" || /^\W*activity\b/i.test(cl(x.text)));
			if (items.slice(i, at).some((x) => re("noted").test(cl(x.text) + " " + said(x))) || (own && re("asked_in_activity").test(cl(own.text) + " " + said(own))) || next.find((x) => x.type === "table" || cl(x.text) || said(x))?.type === "table") continue;
			const rows = grid(at);
			// a first column with only a name over it («Leadership style») labels the row, it is no box to fill
			const t = items[at];
			if (rows[0].length > 2 && rows.slice(1).every((r) => !r[0]) && !t.block.cellSpans && !(t.block.links ?? []).length) items[at] = { ...t, block: { ...t.block, rows: t.block.rows.map((r) => r.slice(1)) } };
			const hand = !ready(at), made = (x, more) => ({ ...items[i], type: "tag", text: " [" + x + "] ", parse: normaliser.Parse(" [" + x + "] "), blackAfter: "", ...more });
			if (hand) items.splice(at + 1, 0, made("End interactive"));   // the box holds its table and nothing after it
			items.splice(at, 0, made("Drag and drop", { _saidAbove: said(items[i]), _handOff: hand }));
			run?.AddNote?.("info", "InteractiveScanner", "«" + said(items[i]).slice(0, 80) + "» asks for a drag and drop of the table under it (worded_drag).");
			i = at + 1;
		}
	}

	/** The tiles typed under the empty board they go on, each with its place in brackets, stay with it (opener_rule.board_tiles; env DDBOARD_OFF). */
	static #boardTiles(items, normaliser, run) {
		const c = DataService.Data.BoundaryBank?._meta?.opener_rule?.board_tiles;
		if (!c || c.enabled === false || !normaliser || (typeof process !== "undefined" && process.env && process.env[c.env ?? "DDBOARD_OFF"])) return;
		const cl = (x) => String(x ?? "").replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, " ").replace(/\*\*|__/g, "").replace(/\s+/g, " ").trim(), re = (k) => new RegExp(c[k], "iu");
		const name = (x) => cl(typeof x === "string" ? x : x?.text).replace(/https?:\S+/g, " ").replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim(), low = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
		const tag = (x) => String(x?.type === "tag" ? x.parse?.primary?.tag ?? "" : ""), asks = (x) => x?.type === "tag" && x.parse?.primary?.directive === "INTERACTIVE" && !re("inline").test(cl(x.text));
		for (let t = 1; t < items.length; t++) {
			if (items[t].type !== "table" || items[t].consumedBy !== undefined) continue;
			const rows = (items[t].block?.rows ?? []).map((r) => (r ?? []).map(name)), w = rows[0]?.length ?? 0;
			if (w < 2 || rows.length < 2) continue;
			const cols = rows[0].every(Boolean) && rows.slice(1).flat().every((x) => !x), side = !cols && w === 2 && rows.slice(1).every((r) => r[0] && !r[1]);
			if (!cols && !side) continue;
			let k = t - 1; while (k >= 0 && t - k <= c.look_back && items[k].type !== "table" && !asks(items[k]) && !re("stops").test(tag(items[k]))) k--;
			if (!asks(items[k]) || !re("asked").test(cl(items[k].text))) continue;
			const names = (cols ? rows[0] : rows.map((r) => r[0])).map(low), place = (x) => [...cl(x).matchAll(/\[([^\[\]]*)\]/g)].some((m) => { const p = low(m[1].replace(re("answer_prefix"), "")); return p.length > 1 && names.some((n) => n === p || (p.length > 3 && (n.includes(p) || p.includes(n)))); });
			const dark = (i, more) => { const x = items[i]; items[i] = { ...x, type: "black", text: "\u{1f534}[RED TEXT]" + String(x.text ?? "") + "[/RED TEXT]\u{1f534}" + String(x.blackAfter ?? ""), parse: undefined, blackAfter: "", ...more }; };
			// «Definitely include [static]»: how the place behaves is no part of its name
			const still = (y) => { const f = (s) => String(s ?? "").replace(re("still_mark"), " ").replace(/\u{1f534}\[RED TEXT\]\s*\[\/RED TEXT\]\u{1f534}/gu, " "); return typeof y === "string" ? f(y) : { ...y, text: f(y?.text) }; };
			const plain = () => { items[t] = { ...items[t], _board: true, block: { ...items[t].block, rows: items[t].block.rows.map((x) => x.map(still)) } }; };
			const end = (i) => { let e = i; while (e < items.length && ((items[e].type === "tag" && re("own_button").test(cl(items[e].text) + " " + cl(items[e].blackAfter))) || (items[e].type === "black" && !cl(items[e].text)))) e++; if (asks(items[e])) { items.splice(i, e - i); return i - 1; }   // the next request ends it
				items.splice(i, e - i, { ...items[i - 1], type: "tag", text: " [End interactive] ", parse: normaliser.Parse(" [End interactive] "), blackAfter: "", block: undefined, consumedBy: undefined }); return i; };
			// the tiles typed over the board («a. Auckland is growing quickly. [Population growth]»)
			let up = 0; for (let i = k + 1; i < t; i++) if (place(items[i].text)) up++;
			// only a heading, a hover note or a place that reads as another tag («[Less important]») parts the board and its tiles: any other board is read whole already
			const parts = (x) => x.type === "tag" && !!x.parse?.primary && ((x.parse.primary.directive === "INTERACTIVE" && re("inline").test(cl(x.text))) || (place(x.text) && !re("answer_tag").test(tag(x))));
			const f = items.findIndex((x, i) => i > k && place(x.text)), h = up >= c.min_tiles ? items.slice(k + 1, f).findIndex((x) => /^h[1-6]$|^heading$/.test(tag(x)) && cl(x.blackAfter).split(" ").length <= c.label_words) : -1;
			if (up >= c.min_tiles && h < 0 && !items.slice(f, t).some(parts)) continue;
			if (up >= c.min_tiles) {
				for (let i = k + 1; i < t; i++) if (items[i].type === "tag" && (i >= f || i - k - 1 >= h && h >= 0) && !asks(items[i])) { if (i - k - 1 === h) items[i] = { ...items[i], type: "black", text: String(items[i].blackAfter ?? "").split("\n").slice(1).join("\n"), parse: undefined, blackAfter: "" }; else dark(i); }
				plain(); t = end(t + 1);
				run?.AddNote?.("info", "InteractiveScanner", up + " tiles typed over their board stay with it (board_tiles).");
				continue;
			}
			let first = t + 1, last = -1, n = 0;
			while (first < items.length && first - t <= c.within && items[first].type !== "table" && !asks(items[first]) && !place(items[first].text)) first++;
			if (first >= items.length || !place(items[first].text)) {
				// every tile in one line under the board («Answers: Renewable = solar energy, … Non-Renewable = soil, …»): the board ends with that line
				let a = t + 1; while (a < items.length && items[a].type !== "table" && !cl(items[a].text) && !cl(items[a].blackAfter)) a++;
				const said = cl(items[a]?.text);
				if (items[a]?.type !== "table" && re("key_line").test(said) && names.every((n) => (" " + low(said.replace(/=/g, " equals ")) + " ").includes(" " + n + " equals ")) && !cl(items[a].blackAfter)) { items[t] = { ...items[t], _board: true }; t = end(a + 1); }
				continue;
			}
			for (let i = first, miss = 0; i < items.length && miss <= c.gap && items[i].type !== "table" && !re("stops").test(tag(items[i])); i++) { if (place(items[i].text)) { n++; last = i; miss = 0; } else if (cl(items[i].text)) miss++; }
			if (n < c.min_tiles) continue;
			// a heading over the tiles («Sentences [Draggable]») is only their label
			const over = items.slice(t + 1, first), heads = over.filter((x) => /^h[1-6]$|^heading$/.test(tag(x)));
			if (heads.some((x) => cl(x.blackAfter).split(" ").length > c.label_words && !/\n/.test(String(x.blackAfter)))) continue;
			if (!heads.length && !items.slice(first, last + 1).some(parts)) continue;
			for (let i = t + 1; i <= last; i++) {
				const x = items[i]; if (x.type !== "tag") continue;
				if (heads.includes(x)) { const rest = String(x.blackAfter ?? "").split("\n").slice(1).join("\n"); items[i] = { ...x, type: "black", text: rest, parse: undefined, blackAfter: "" }; continue; }
				dark(i);
			}
			const own = items[last].block; let e = last + 1; while (e < items.length && own && items[e].block === own && items[e].type !== "table") e++;
			plain(); e = end(e);
			run?.AddNote?.("info", "InteractiveScanner", n + " tiles typed under their board stay with it (board_tiles).");
			t = e;
		}
	}

	/** A request typed above its activity's heading is read after it (opener_rule.request_before_heading; env REQHEAD_OFF). */
	static #requestBeforeHeading(items, normaliser, run) {
		const c = DataService.Data.BoundaryBank?._meta?.opener_rule?.request_before_heading;
		if (!c || c.enabled === false || !normaliser || (typeof process !== "undefined" && process.env && process.env[c.env ?? "REQHEAD_OFF"])) return;
		const cl = (x) => String(x?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/\s+/g, " ").trim(), tag = (x) => String(x?.type === "tag" ? x.parse?.primary?.tag ?? "" : "");
		const act = new RegExp(c.activity_pattern, "i"), type = new RegExp(c.types, "i"), not = new RegExp(c.not_types, "i"), head = new RegExp(c.heads, "i"), stop = new RegExp(c.stops, "i"), ans = new RegExp(c.answer_pattern, "i");
		const act1 = (i) => { let k = i - 1; while (k >= 0 && items[k].type === "black" && !cl(items[k])) k--; return tag(items[k]) === "activity"; };
		for (let i = 0; i + 2 < items.length; i++) {
			const it = items[i], h = items[i + 1];
			if (it.type !== "tag" || it.consumedBy !== undefined || String(it.blackAfter ?? "").trim() || !head.test(tag(h)) || !String(h.blackAfter ?? "").trim()) continue;
			const both = act.exec(cl(it)), ask = both ? normaliser.Parse(both[2] + " ") : it.parse;
			if (ask?.primary?.directive !== "INTERACTIVE" || (!both && /^\W*(?:end\s+)?activity\b|\bactivity\s*(?:\d|box)/i.test(cl(it)))) continue;
			const said = both ? both[2] : cl(it);
			if (!type.test(said) || not.test(said)) continue;
			let marks = 0, ok = false, at = 0;
			if (c.numbered) {
				const near = items.slice(i + 2, i + 2 + c.look), stopAt = near.findIndex((x) => stop.test(tag(x)) || x.type === "table"), L = (stopAt < 0 ? near : near.slice(0, stopAt)).flatMap((x) => String((x.type === "tag" ? x.blackAfter : x.text) ?? "").split("\n")).map((x) => x.trim()).filter(Boolean);
				// words of its own first, then «1. … A. … B. …»
				if (L.length && !new RegExp(c.numbered).test(L[0]) && L.filter((x) => new RegExp(c.numbered).test(x)).length > 1 && L.filter((x) => new RegExp(c.lettered).test(x)).length > 3) continue;
			}
			for (let k = i + 2; k < Math.min(items.length, i + 2 + c.look) && !ok; k++) {
				const x = items[k];
				if (x.type === "table") { at = k; ok = k - i - 2 < c.table_within && (x.block?.rows ?? []).length > 1 && (x.block.rows[0] ?? []).length > 1 && !/\n|\s\/\s/.test((x.block.rows[0] ?? []).map((y) => String(typeof y === "string" ? y : y?.text ?? "").trim()).slice(0, 1).join("")); break; }   // an instruction typed in the first cell is the old reading's
				if (tag(x) === "image" && !String(x.blackAfter ?? "").trim()) break;   // a picture to be drawn first: the box would take it
				if (stop.test(tag(x)) || (x.type === "tag" && x.parse?.primary?.directive === "INTERACTIVE" && !ans.test(cl(x)))) break;
				if (x.type === "tag" && ans.test(cl(x)) && ++marks > 1) ok = true;
			}
			if (!ok) continue;
			// a task before it whose own box is still open: that box ends here, as it would have at the request
			let shut = false;
			if (!both && c.open_box !== false && !act1(i)) {
				let k = i - 1;
				while (k >= 0 && !/^(?:activity|end[_ ]activity|end[_ ]page|lesson|h[12])$/.test(tag(items[k])) && !/^\W*end\b/i.test(items[k].type === "tag" ? cl(items[k]) : "")) k--;
				shut = k >= 0 && tag(items[k]) === "activity" && !/^\W*end\b/i.test(cl(items[k])) && items.slice(k + 1, i).some((x, q, all) => x.type === "tag" && /^\W*answers?\s+(?:guide|key)\b/i.test(cl(x)) && all.slice(q + 1).some((y) => /^h[2-6]$/.test(tag(y))));
			}
			let moved = it;
			// what the writer says between the request and its table: the drag reader needs it to tell a sort from a match
			const between = items.slice(i + 1, at || i + 2).filter((x) => x.type !== "table").map((x) => cl({ text: `${x.type === "tag" ? "" : x.text ?? ""} ${x.blackAfter ?? ""}` })).join(" ").trim();
			h._overRequest = true;
			if (both) { moved = { ...it, text: " " + both[2] + " ", parse: ask, blackAfter: "" }; it.text = " " + both[1] + " "; it.parse = normaliser.Parse(both[1] + " "); items.splice(at || i + 2, 0, moved); }
			// over a table it goes straight above it: the words between the heading and the table are the activity's own
			else if (at && act1(i) && items.slice(i + 2, at).every((x) => x.type === "black" || (/^(?:body|text|paragraph|list)$/.test(tag(x)) && !/🔴/u.test(String(x.blackAfter ?? ""))))) continue;   // its own activity tag above it and only plain words before the table: the heading-then-table rule reads it (heading_table_owner)
			else { items.splice(at || i + 2, 0, it); items.splice(i, 1); if (shut) { items.splice(i, 0, { ...it, text: " [End activity] ", parse: normaliser.Parse(" [End activity] "), blackAfter: "" }); if (at) at++; i++; } }
			if (!both && c.own_box && new RegExp(c.own_box, "i").test(said) && !act1(items.indexOf(h))) { items.splice(items.indexOf(h), 0, { ...it, text: " [Activity] ", parse: normaliser.Parse(" [Activity] "), blackAfter: "" }); i++; }
			moved._saidAbove = between;
			// «[correct answers are currently in place]» is about the table: it goes down with the request
			for (let k = items.indexOf(moved) - 1, w = items.indexOf(moved); k > i; k--) if (tag(items[k]) === "correct" && !String(items[k].blackAfter ?? "").trim()) { items.splice(w, 0, items.splice(k, 1)[0]); w--; }
			run?.AddNote?.("info", "InteractiveScanner", "«" + cl(moved) + "» stood above its heading: read after it (request_before_heading).");
			i++;
		}
	}

	/**
	 * Inside panel N of a numbered set the writer closes with «[end accordion]» further on (only panels N+1, N+2 … between): the line is panel N's own (a sub-heading, the paragraph after
	 * its table), never the start of a new section (member_rule.numbered_panel_ahead; env ACCPANELAHEAD_OFF).
	 */
	static #numberedPanelAhead(items, j, bundle, mr) {
		const cfg = mr?.numbered_panel_ahead;
		if (!cfg || cfg.enabled === false || !(cfg.types ?? []).includes(bundle.type)) return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "ACCPANELAHEAD_OFF"]) return false;
		const re = new RegExp(cfg.number_pattern, "i");
		const numOf = (x) => (x?.type === "tag" && x.parse?.primary?.tag === bundle.type
			? parseInt(String(x.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").trim().match(re)?.[1] ?? "", 10) : NaN);
		let cur = NaN;
		for (const m of [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])]) { const v = numOf(m); if (!Number.isNaN(v)) cur = v; }
		if (Number.isNaN(cur)) return false;
		const stop = new Set((cfg.stop_tags ?? []).map((t) => String(t).toLowerCase()));
		for (let k = j + 1; k < items.length; k++) {
			const it = items[k];
			if (it.type !== "tag") continue;
			const p = it.parse?.primary;
			if (!p) continue;
			if (p.tag === bundle.type) { if (numOf(it) !== cur + 1) return false; cur += 1; continue; }
			if (cfg.other_interactive_stops && p.directive === "INTERACTIVE") return false;   // a carousel in the set keeps its own placeholder
			if (p.directive === "CONTAINER_CLOSE") return (cfg.closer_tags ?? []).includes(String(p.tag).toLowerCase());   // the writer closes the set
			if (stop.has(String(p.tag).toLowerCase()) || p.directive === "PAGE_BOUNDARY") return false;
		}
		return false;
	}

	/** A line inside slide N is the slide's while slide N+1 lies ahead; in the last slide until it has its own front and back, where the slides before it have theirs (numbered_slides_absorb.faces; env SLIDESERIES_OFF). */
	static #slideAhead(items, j, bundle, cfg) {
		if (!cfg?.faces || cfg.enabled === false || !(cfg.types ?? []).includes(bundle.type) || (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "SLIDESERIES_OFF"])) return false;
		const re = new RegExp(cfg.number_pattern, "i"), face = new RegExp(cfg.faces, "i"), no = (m) => (m?.type === "tag" ? Number(re.exec(String(m.text ?? ""))?.[1] ?? 0) : 0), held = [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])];
		const at = held.findLastIndex((m) => no(m)), cur = at < 0 ? 0 : no(held[at]), isFace = (m) => m.type === "tag" && face.test(String(m.text ?? ""));
		if (!cur || !held.some(isFace)) return false;
		const stop = new Set(cfg.stop_tags ?? []);
		for (let k = j + 1; k < items.length; k++) {
			const p = items[k].type === "tag" ? items[k].parse?.primary : null, n = no(items[k]);
			if (n) return n === cur + 1;
			if (p && (stop.has(String(p.tag).toLowerCase()) || p.directive === "PAGE_BOUNDARY")) break;
		}
		return cur > 1 && !held.slice(at).some(isFace);
	}

	/** An interactive typed inside slide N belongs to it while slide N+1 lies ahead; in the last slide, where an earlier slide holds one of its kind (numbered_slides_absorb; env SLIDESERIES_OFF). Returns where the slide ends, 0 when it does not. */
	static #slideHolds(items, j, bundle, extra, cfg) {
		if (!cfg || cfg.enabled === false || !(cfg.types ?? []).includes(bundle.type) || (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "SLIDESERIES_OFF"])) return 0;
		const re = new RegExp(cfg.number_pattern, "i"), no = (m) => (m?.type === "tag" ? Number(re.exec(String(m.text ?? ""))?.[1] ?? 0) : 0), held = [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])];
		const cur = held.map(no).filter(Boolean).pop() ?? 0;
		if (!cur || held.some((m) => m.type === "tag" && m.parse?.primary?.tag === bundle.type && new RegExp(cfg.not_with, "i").test(String(m.text ?? "")))) return 0;
		const stop = new Set(cfg.stop_tags ?? []), own = new RegExp(cfg.slide_words, "i");
		let words = -1;
		for (let k = j + 1; k < items.length; k++) {
			const p = items[k].type === "tag" ? items[k].parse?.primary : null, n = no(items[k]);
			if (n) return n === cur + 1 ? (words > j ? words : k) : 0;
			// «[text below image on slide]»: the slide's own words, not the interactive's before it
			if (words < 0 && items[k].type === "tag" && p?.directive !== "INTERACTIVE" && own.test(String(items[k].text ?? ""))) words = k;
			if (p && (stop.has(String(p.tag).toLowerCase()) || p.directive === "PAGE_BOUNDARY")) break;
		}
		const at = held.findLastIndex((m) => no(m));
		return cur > 1 && held.slice(0, at).some((m) => m.type === "nested" && m.nestedBundle?.type === extra) && !held.slice(at).some((m) => m.type === "nested" && m.nestedBundle?.type === extra) ? items.length : 0;
	}

	/**
	 * A slideshow of videos holds the writer's run of videos and ends after the last one: «[Video Slideshow]», two «[Video]» lines, then a
	 * speech bubble. A request no tag names («[Insert carousel??]», «[insert media] slide show – 5x videos») is read as the opener where the run
	 * stands under it (opener_rule.video_set; env VIDEOSET_OFF). Between the videos a title or a paragraph belongs to its video.
	 */
	static #videoSet(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.video_set;
		if (!cfg || cfg.enabled === false || !normaliser) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "VIDEOSET_OFF"]) return;
		const ask = new RegExp(cfg.request_pattern, "i"), url = new RegExp(cfg.url_pattern, "i"), texts = new Set(cfg.text_tags ?? []), heads = new Set(cfg.title_tags ?? []);
		const tag = (x) => (x?.type === "tag" ? String(x.parse?.primary?.tag ?? "").toLowerCase() : "");
		const blank = (x) => (x.type === "black" && !String(x.text ?? "").trim()) || (x.type === "tag" && !x.parse?.primary && !/\[/.test(String(x.text ?? "")) && !String(x.blackAfter ?? "").trim());
		const plays = (x) => (tag(x) === "video" || tag(x) === "slide n") && (url.test(`${x.text ?? ""} ${x.blackAfter ?? ""}`) || (tag(x) === "video" && (x.block?.links ?? []).some((l) => url.test(String(l.target ?? "")))));
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (it.type !== "tag" || it.consumedBy !== undefined) continue;
			const unread = !it.parse?.primary && ask.test(String(it.text ?? ""));
			if (!unread && (tag(it) !== "carousel" || it.parse.primary.directive !== "INTERACTIVE" || String(it.blackAfter ?? "").trim())) continue;
			let last = -1, videos = 0, lead = 0, between = 0, sinceVideo = 0, k = i + 1;
			const titles = [];
			for (; k < items.length; k++) {
				const x = items[k];
				if (x.consumedBy !== undefined) break;
				if (blank(x)) continue;
				if (plays(x)) { if (sinceVideo && videos) between++; videos++; last = k; sinceVideo = 0; continue; }
				const t = tag(x);
				if (!(heads.has(t) || texts.has(t)) || ++sinceVideo > (cfg.max_text_between ?? 2)) break;
				if (heads.has(t)) titles.push(k);
				if (!videos) lead++;
			}
			if (videos < (cfg.min_videos ?? 2)) continue;
			// the writer's own closer follows: nothing to add
			if (!unread && k < items.length && items[k].parse?.primary?.directive === "CONTAINER_CLOSE" && /carousel|slide/i.test(tag(items[k]))) continue;
			// a set that a paragraph, a link or a button follows already ends well: only another interactive or a title after it is mistaken for a slide
			let nx = last + 1;
			while (nx < items.length && blank(items[nx])) nx++;
			const after = items[nx]?.parse?.primary;
			if (!unread && !titles.length && after?.directive !== "INTERACTIVE") continue;
			// the next pop-up, tile or panel of the set these videos stand in: the set goes on
			if (!unread && after?.directive === "INTERACTIVE" && (cfg.host_tags ?? []).includes(String(after.tag).toLowerCase()) && items.slice(Math.max(0, i - (cfg.host_look_back ?? 40)), i).some((x) => (cfg.host_tags ?? []).includes(tag(x)))) continue;
			if (!unread && titles.some((q) => q > last)) continue;
			// «[Video] … [Body] …» over and over: the paragraph after the last video is that video's too
			if (!lead && between >= (videos - 1) / 2 && between) for (let q = last + 1; q < items.length; q++) { if (blank(items[q])) continue; if (texts.has(tag(items[q]))) last = q; break; }
			const op = normaliser.Parse("[carousel] "), cl = normaliser.Parse("[end carousel] "), hd = normaliser.Parse("[h4] ");
			if (op?.primary?.tag !== "carousel" || cl?.primary?.directive !== "CONTAINER_CLOSE") return;
			if (unread) {
				it.text = "[carousel]"; it.parse = op; it.blackAfter = "";
				// two slides typed in one paragraph: each keeps its own address only
				for (const x of items.slice(i + 1, last + 1)) {
					const own = `${x.text ?? ""} ${x.blackAfter ?? ""}`, links = (x.block?.links ?? []).filter((l) => l.target && own.includes(String(l.target).trim()));
					if (links.length && links.length < x.block.links.length) x.block = { ...x.block, links };
				}
			}
			for (const q of titles) if (q < last && items[q].parse.primary.directive === "SECTION_MARKER") {
				// «[title] Short film», then its paragraph: the title leads the paragraph, above the video
				const nextText = items[q + 1], words = String(items[q].blackAfter ?? "").trim();
				if (words && tag(nextText) === "body" && String(nextText.blackAfter ?? "").trim()) {
					nextText.blackAfter = `**${words.replace(/\*\*/g, "")}**\n${String(nextText.blackAfter).trim()}`;
					items[q] = { type: "black", text: "", block: items[q].block };
				} else { items[q].text = "[H4]"; items[q].parse = hd; }
			}
			items.splice(last + 1, 0, { type: "tag", text: "[end carousel]", parse: cl, blackAfter: "", block: items[last].block, _tableCell: true });
			run?.AddNote?.("info", "InteractiveScanner", `a slideshow of ${videos} videos ends after its last video (video_set).`);
			// the writer's red words between the slides («Use from 0.30min to 3.24 only.») stay on the page, under the slideshow
			const said = [];
			if (unread) for (let q = last; q > i; q--) if (items[q].type === "tag" && !items[q].parse?.primary && String(items[q].text ?? "").trim()) said.unshift(items.splice(q, 1)[0]);
			last -= said.length;
			items.splice(last + 2, 0, ...said);
			i = last + 1 + said.length;
		}
	}

	/** «[Link to create Click Drop Activity 6]»: a link to another activity, not a new click drop (opener_rule.link_names_widget; env LINKNAMESWIDGET_OFF). */
	static #linkNamesWidget(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.link_names_widget;
		if (!cfg || cfg.enabled === false || !normaliser) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "LINKNAMESWIDGET_OFF"]) return;
		const re = new RegExp(cfg.pattern, "i");
		for (const it of items) {
			if (it.type !== "tag" || it.consumedBy !== undefined || it.parse?.primary?.directive !== "INTERACTIVE" || !re.test(String(it.text ?? "").trim())) continue;
			const p = normaliser.Parse(cfg.read_as);
			if (!p?.primary) continue;
			run?.AddNote?.("info", "InteractiveScanner", `«${String(it.text).trim()}» read as a link to another part of the page (link_names_widget).`);
			it.parse = { ...p, remainders: [String(it.text).replace(/[\[\]]/g, "").trim()] };
		}
	}

	/** A whole sentence after «[Activity embedded]» is a paragraph of the lesson, not an activity box (opener_rule.embedded_sentence; env EMBEDDEDTAG_OFF). */
	static #embeddedSentence(items, normaliser) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.embedded_sentence;
		if (!cfg || cfg.enabled === false || !normaliser) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "EMBEDDEDTAG_OFF"]) return;
		const tag = new RegExp(cfg.tag_pattern, "i"), deny = new RegExp(cfg.deny_pattern, "i"), end = new RegExp(cfg.end_pattern, "u");
		const ends = [];
		for (const it of items) {
			if (it.type !== "tag" || it.consumedBy !== undefined || !tag.test(String(it.text ?? "").trim())) continue;
			const line = String(it.blackAfter ?? "").trim().split(/\n/)[0].replace(/[*_]/g, "").trim();
			if (line.split(/\s+/).length < cfg.min_words || !end.test(line) || deny.test(line)) continue;
			// a question with its own button under it («… and why?», «[Add button] Quiz») is the activity's task
			if (cfg.own_button && /\?\W*$/.test(line)) {
				const at = items.indexOf(it), next = items.slice(at + 1).filter((x) => x.type !== "black" || String(x.text ?? "").trim()).slice(0, cfg.own_button_within ?? 3), stop = next.findIndex((x) => /^(?:h[1-6]|activity)$/.test(x.parse?.primary?.tag ?? ""));
				if ((stop < 0 ? next : next.slice(0, stop)).some((x) => x.type === "tag" && new RegExp(cfg.own_button, "i").test(`${x.text ?? ""} ${x.blackAfter ?? ""}`))) continue;
			}
			it.text = cfg.as;
			it._endsWidget = true;
			it.parse = normaliser.Parse(cfg.as);
			ends.push(it);
		}
		// straight after the activity's own journal button the activity is over: its box closes before the sentence (ANZH301 6A)
		if (cfg.close_after) for (const it of ends) {
			const at = items.indexOf(it), last = items.slice(0, at).reverse().find((x) => x.type !== "black" ? !/^\W*$/.test(String(x.text ?? "")) || String(x.blackAfter ?? "").trim() : String(x.text ?? "").trim());
			if (last?.type === "tag" && new RegExp(cfg.close_after, "i").test(`${last.text ?? ""} ${last.blackAfter ?? ""}`)) this.#endActivityBefore(items, at, normaliser);
		}
	}

	/** An «[End activity]» the writer left out, put in front of the item at i. */
	static #endActivityBefore(items, i, normaliser) {
		let open = false;
		for (const x of items.slice(0, i)) {
			const p = x?.parse?.primary;
			if (p?.tag === "activity") open = true;
			else if (p?.directive === "PAGE_BOUNDARY" || (p?.directive === "CONTAINER_CLOSE" && /activity/.test(p.tag ?? ""))) open = false;
		}
		if (open) items.splice(i, 0, { ...items[i], type: "tag", text: "[End activity]", blackAfter: "", table: undefined, consumedBy: undefined, _endsWidget: undefined, parse: normaliser.Parse("[End activity]") });
	}

	/** «[Interactive] Please embed this video …» asks for something to be placed, not built (opener_rule.placed_media; env PLACEDMEDIA_OFF). */
	static #placedMedia(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.placed_media;
		if (!cfg || cfg.enabled === false || !normaliser) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "PLACEDMEDIA_OFF"]) return;
		const ask = new RegExp(cfg.pattern, "i"), bare = new RegExp(cfg.bare_pattern, "i"), source = new RegExp(cfg.bare_words_pattern, "i"), deny = new RegExp(cfg.deny_pattern, "i");
		let placed = false;
		const clip = cfg.clip_pattern ? new RegExp(cfg.clip_pattern, "i") : null, label = cfg.label_pattern ? new RegExp(cfg.label_pattern, "i") : null;
		for (const it of items) {
			if (it.type !== "tag" || it.consumedBy !== undefined || it.parse?.primary?.tag !== "interactive") continue;
			const t = String(it.text ?? "").trim(), after = String(it.blackAfter ?? "").replace(/[*_]/g, "").trim();
			if (bare.test(t) ? !source.test(after) : !ask.test(t) || deny.test(t)) continue;
			const text = bare.test(t) ? cfg.bare_as : t.replace(/^[^\]]*\]\s*/, ""), p = normaliser.Parse(text);
			run?.AddNote?.("info", "InteractiveScanner", `«${t.slice(0, 80)}» asks for something to be placed on the page, not for a task (placed_media).`);
			it.text = text;
			it.parse = p;
			placed = true;
			it._placedAsk = !bare.test(t);
			if (clip?.test(after) && bare.test(t)) { it.text = after; it.blackAfter = ""; it.parse = normaliser.Parse(after); }   // «Just 00.00–01.42: Introduction …»: which part of the recording to use
		}
		if (!placed) return;
		// a picture asked for by a page's address, not a picture's own, keeps the address in the request above it
		const under = new Set();
		for (const [k, it] of items.entries()) {
			if (!it._placedAsk) continue;
			const seen = [];
			for (const x of items.slice(k + 1, k + 4)) {
				if (x.consumedBy !== undefined || x.type !== "tag" || x.parse?.primary?.tag !== "image") break;
				under.add(x);
				const u = [String(x.text ?? ""), String(x.blackAfter ?? ""), ...(x.links ?? x.block?.links ?? []).map((l) => String(l?.target ?? ""))].join(" ").match(/https?:\/\/[^\s\]<>"]+/)?.[0]?.replace(/[*.,;)]+$/, "");
				if (u && !/istockphoto/i.test(u) && !seen.includes(u)) seen.push(u);
			}
			if (seen.length) it.text = `${String(it.text).trim()} (${seen.join(" ; ")})`;
		}
		// «[Insert image] Image link: War industry workers [LINK: teara.govt.nz/…]» with no request above it: its address in a note of its own
		for (let k = items.length - 1; k >= 0; k--) {
			const x = items[k];
			if (x.type !== "tag" || x.consumedBy !== undefined || under.has(x) || x.parse?.primary?.tag !== "image" || !/\bimage\s+link\b/i.test(String(x.text ?? ""))) continue;
			const said = String(x.blackAfter ?? ""), l = (x.links ?? x.block?.links ?? []).find((y) => String(y?.text ?? "").trim().length > 3 && said.includes(String(y.text).trim()))?.target ?? "";
			if (!/^https?:/.test(l) || /istockphoto|shutterstock|\.(?:jpe?g|png|gif|webp)\b/i.test(l)) continue;
			items.splice(k, 0, { ...x, text: `Image: ${l}`, blackAfter: "", parse: { ...normaliser.Parse("[please add]"), class: "instruction", primary: null } });
		}
		// the check and reset buttons of a task that stays a note are requests too, never dead buttons
		for (const it of items) if (it.type === "tag" && it.consumedBy === undefined && it.parse?.primary?.tag === "button" && /^\W*add button\W+(?:check answers?|reset)\W*$/i.test(String(it.text ?? "")) && !/\p{L}/u.test(String(it.blackAfter ?? ""))) it.parse = { ...normaliser.Parse("[please add]"), class: "instruction", primary: null };
		for (const it of items) {
			if (it.consumedBy !== undefined) continue;
			// «Source 2:» typed in red before its words is what the task calls them by
			if (label && it.type === "tag" && !it.parse?.primary && label.test(String(it.text ?? ""))) {
				it.blackAfter = `**${String(it.text).trim()}** ${String(it.blackAfter ?? "").trim()}`.trim();
				it.text = cfg.bare_as;
				it.parse = normaliser.Parse(cfg.bare_as);
			} else if (cfg.address_scraps) {
				for (const [from, to] of cfg.address_scraps) for (const k of ["text", "blackAfter"]) if ((k === "text") === (it.type === "black") && it[k]) it[k] = String(it[k]).replace(new RegExp(from, "i"), to);
			}
		}
	}

	/** «[Click Drop Activity 1] 4A …»: a part of the lesson named by its boxes, not a click drop (opener_rule.click_drop_section; env CDSECTION_OFF). */
	static #clickDropSections(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.click_drop_section;
		if (!cfg || cfg.enabled === false || !normaliser) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "CDSECTION_OFF"]) return;
		const rx = (s) => new RegExp(s, "i"), open = rx(cfg.pattern), ids = rx(cfg.ids_pattern), pic = rx(cfg.image_pattern), note = rx(cfg.note_pattern), end = rx(cfg.end_pattern);
		const free = (x) => x?.type === "tag" && x.consumedBy === undefined, words = (x) => String(x.text ?? "").trim();
		const isPart = (x) => { if (!free(x) || !open.test(words(x)) || note.test(words(x))) return false; const cut = words(x).lastIndexOf("]") + 1; return cut > 0 && ids.test(words(x).slice(cut) + String(x.blackAfter ?? "")); };
		if (!items.some(isPart)) return;
		const drop = new Set(), blank = (x) => x?.type === "black" && !String(x.text ?? "").trim(), said = (s) => String(s ?? "").replace(/\(?\s*https?:\/\/\S+/g, " ").replace(/[*_()]/g, " ").replace(/\s+/g, " ").trim();
		const retag = (x, text, after) => { x.text = text; x.blackAfter = after; x.parse = normaliser.Parse(text); };
		let inPart = false, partId = null, asked = null;   // asked: the writer's request for the set, which stays as a note with the pictures to click
		for (let i = 0; i < items.length; i++) {
			const x = items[i];
			if (!free(x)) continue;
			if (isPart(x)) {
				// a part typed with no end tag of its own ends where the next one starts
				if (inPart && cfg.end_tag) { retag(x, cfg.end_tag, ""); x._partEnd = true; } else drop.add(x);
				inPart = true;
				partId = String(`${String(x.text).slice(String(x.text).lastIndexOf("]") + 1)} ${x.blackAfter ?? ""}`).match(/\d{1,2}[A-Z]\b/)?.[0] ?? null;
				const nx = items[i + 1];
				if (free(nx) && pic.test(words(nx))) {   // the picture the learner was to click: its words name the part, when no heading of the writer's does
					let k = i + 2;
					while (k < items.length && blank(items[k])) k++;
					const name = said(nx.blackAfter), head = items[k];
					if (name && cfg.name_tag && !(cfg.heading_tags ?? []).includes(head?.parse?.primary?.tag)) { nx._partPicture = String(nx.blackAfter ?? "").trim(); retag(nx, cfg.name_tag, name[0].toUpperCase() + name.slice(1)); }
					else drop.add(nx);
					if (asked && cfg.keep_note) (asked.pics ??= []).push(String(nx._partPicture ?? nx.blackAfter ?? "").replace(/\s+/g, " ").trim());
				}
			} else if (note.test(words(x))) { if (cfg.keep_note) { (items._asked ??= []).push(asked = { x }); x.parse = { ...x.parse, class: "instruction", primary: null, tags: [], remainders: [], numbers: [] }; } else drop.add(x); }
			else if (inPart && end.test(words(x))) { if (cfg.end_tag) { retag(x, cfg.end_tag, ""); x._partEnd = true; } else drop.add(x); inPart = false; }
			else if (open.test(words(x))) inPart = false;
			else if (inPart && partId && cfg.borrowed_pattern) {   // «[Activity 4A signs and symbols from <address>]» in part 8A: an activity taken from another module, numbered there
				const b = String(x.text ?? "").match(rx(cfg.borrowed_pattern));
				if (b && parseInt(b[2], 10) !== parseInt(partId, 10)) retag(x, String(x.text).replace(b[2], () => partId), x.blackAfter);
			}
		}
		for (const a of items._asked ?? []) if (a.pics?.length) a.x.text = String(a.x.text).replace(/\s*\]\s*$/, "") + `; the pictures: ${a.pics.join("; ")}]`;
		delete items._asked;
		for (let i = items.length - 1; i >= 0; i--) if (drop.has(items[i])) {
			run?.AddNote?.("info", "InteractiveScanner", `«${words(items[i])}» names a part of the lesson, not a click drop (click_drop_section)${pic.test(words(items[i])) ? `; its picture: ${String(items[i].blackAfter ?? "").trim()}` : ""}.`);
			items.splice(i, 1);
		}
	}

	/** «[Accordion two: Safety]»: the panel number written as a word, re-read as «[Accordion 2: Safety]» (opener_rule.accordion_word_number; env ACCWORDNUM_OFF). */
	static #accordionWordNumbers(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.accordion_word_number;
		if (!cfg || cfg.enabled === false || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "ACCWORDNUM_OFF"]) return 0;
		const re = new RegExp(cfg.pattern, "i");
		let n = 0;
		for (const it of items) {
			if (it.type !== "tag" || it.consumedBy !== undefined || it.parse?.primary?.tag !== "accordion") continue;
			const m = String(it.text ?? "").match(re);
			const no = m ? (cfg.words ?? []).indexOf(m[2].toLowerCase()) + 1 : 0;
			if (!no) continue;
			// �[Accordion one:] Introduction�, the title typed in the writer's red after the bracket
			const after = String(it.text).slice(m.index + m[0].length).trim();
			const title = String(m[3] ?? "").trim() || (after && !/[\[\]]/.test(after) && after.split(/\s+/).length <= (cfg.max_title_words ?? 8) ? after : "");
			const own = title && !String(it.blackAfter ?? "").trim();   // �[Accordion one: Introduction]� with nothing typed after it: the title is the panel's
			const text = String(it.text).replace(re, () => `${m[1]} ${no}${title && !own ? `: ${title}` : ""}]`);
			const p = normaliser.Parse(text);
			if (p?.primary?.tag !== "accordion") continue;
			it.text = text;
			it.parse = p;
			if (own) it.blackAfter = title;
			n++;
		}
		if (n) run?.AddNote?.("info", "InteractiveScanner", `${n} accordion tag(s) numbered in words read as numbered panels (accordion_word_number).`);
		return n;
	}

	/** «[Accordion – Tab 3]» / «[accordion – 2]»: the panel number after a dash, re-read as «[accordion 3]» (opener_rule.accordion_dash_number; env ACCDASHNUM_OFF). */
	static #accordionDashNumbers(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.accordion_dash_number;
		if (!cfg || cfg.enabled === false || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "ACCDASHNUM_OFF"]) return 0;
		const re = new RegExp(cfg.pattern, "i");
		let n = 0;
		for (const it of items) {
			if (it.type !== "tag" || it.consumedBy !== undefined) continue;
			const m = String(it.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").trim().match(re);
			if (!m) continue;
			const p = normaliser.Parse(`[accordion ${parseInt(m[1], 10)}] `);
			if (p?.primary?.tag !== "accordion") continue;
			it.text = `[accordion ${parseInt(m[1], 10)}]`;
			it.parse = p;
			n++;
		}
		if (n) run?.AddNote?.("info", "InteractiveScanner", `${n} accordion tag(s) numbered after a dash read as numbered panels (accordion_dash_number).`);
		return n;
	}

	/**
	 * A QUIZ TYPED IN A TABLE AFTER THE ACCORDION IS NOT IN IT: «[Accordion] Tips for answering the questions:», three bullets, then a
	 * table opening «[MTK Quiz – engagement trigger] 1C Teamwork». The accordion's capture took the quiz table and neither was built.
	 * An «[end accordion]» goes before the table unless the writer's own closer or another accordion tag follows it
	 * (opener_rule.quiz_table_ends_accordion; env ACCQUIZEND_OFF).
	 */
	static #quizTableEndsAccordion(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.quiz_table_ends_accordion;
		if (!cfg || cfg.enabled === false || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "ACCQUIZEND_OFF"]) return 0;
		const cellRe = new RegExp(cfg.table_open_pattern, "i");
		const stops = new Set((cfg.stop_tags ?? []).map((t) => String(t).toLowerCase()));
		const tagOf = (x) => (x?.type === "tag" ? String(x.parse?.primary?.tag || "").toLowerCase() : "");
		const bare = (t) => String(t ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\s+/g, " ").trim();
		const ends = (x) => x?.type === "tag" && x.parse?.primary?.directive === "CONTAINER_CLOSE";
		let n = 0;
		for (let i = 0; i < items.length; i++) {
			if (tagOf(items[i]) !== "accordion" || ends(items[i]) || items[i].consumedBy !== undefined) continue;
			let t = i + 1, body = 0;
			while (t < items.length && items[t].type !== "table" && !ends(items[t]) && tagOf(items[t]) !== "accordion" && !stops.has(tagOf(items[t]))) {
				if (bare(items[t].text) || bare(items[t].blackAfter)) body++;
				t++;
			}
			const tbl = items[t];
			if (!body || tbl?.type !== "table" || !cellRe.test(bare(tbl.block?.rows?.[0]?.[0]))) continue;
			let a = t + 1;
			while (a < items.length && !ends(items[a]) && tagOf(items[a]) !== "accordion" && !stops.has(tagOf(items[a]))) a++;
			if (a < items.length && !stops.has(tagOf(items[a]))) continue;   // the writer's closer or a later panel: the table is inside
			const cl = normaliser.Parse("[end accordion] ");
			if (cl?.primary?.directive !== "CONTAINER_CLOSE") continue;
			items.splice(t, 0, { type: "tag", text: "[end accordion]", parse: cl, blackAfter: "", block: tbl.block, _tableCell: true });
			run?.AddNote?.("info", "InteractiveScanner", "an accordion ends before the quiz typed in a table after it (quiz_table_ends_accordion).");
			n++; i = t;
		}
		return n;
	}

	/**
	 * A FILE REQUEST AFTER ITS NAME: «[body] Assessment Task US 29302 [insert file] [dev - from folder …]» is the button «Assessment Task
	 * US 29302», as «[insert file] NAME» already is. The rest of the red words stay a note (opener_rule.file_after_name; env FILEAFTERNAME_OFF).
	 */
	static #fileAfterName(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.file_after_name;
		if (!cfg || cfg.enabled === false || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "FILEAFTERNAME_OFF"]) return 0;
		const re = new RegExp(cfg.request_pattern, "i"), hosts = new Set(cfg.name_tags ?? []);
		const bare = (t) => String(t ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\s+/g, " ").trim();
		let n = 0;
		for (let i = 0; i + 1 < items.length; i++) {
			const it = items[i], nx = items[i + 1];
			if (it.type !== "tag" || nx.type !== "tag" || it.block !== nx.block || it.consumedBy !== undefined || nx.consumedBy !== undefined) continue;
			if (!hosts.has(String(it.parse?.primary?.tag || "").toLowerCase()) || bare(nx.blackAfter)) continue;
			const name = bare(it.blackAfter), m = bare(nx.text).match(re);
			if (!name || name.length > (cfg.name_max ?? 90) || /[.?!:]$/.test(name) || !m) continue;
			const b = normaliser.Parse("[button] ");
			if (b?.primary?.tag !== "button") continue;
			const rest = bare(nx.text).slice(m[0].length).trim();
			it.text = "[button]"; it.parse = b;
			if (rest) { nx.text = rest.startsWith("[") ? rest : "[" + rest; nx.parse = normaliser.Parse(nx.text); } else items.splice(i + 1, 1);
			n++;
		}
		if (n) run?.AddNote?.("info", "InteractiveScanner", n + " file request(s) typed after the file's name read as buttons (file_after_name).");
		return n;
	}

	/**
	 * A PICTURE THAT IS A LINK, TYPED IN FOUR LINES: «[Image to link: Left]», «Image: <stock picture>», «Link: <address>», «[Label: Left] Try the
	 * Te Papa activity book.» → the picture, then its label carrying the address (opener_rule.linked_picture; env LINKEDPIC_OFF).
	 */
	static #linkedPictures(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.linked_picture;
		if (!cfg || cfg.enabled === false || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "LINKEDPIC_OFF"]) return 0;
		const R = (k) => new RegExp(cfg[k], "i");
		const open = R("opener_pattern"), pic = R("picture_pattern"), link = R("link_pattern"), label = R("label_pattern");
		const bare = (t) => String(t ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\s+/g, " ").trim();
		const is = (x, re) => x?.type === "tag" && x.consumedBy === undefined && re.test(bare(x.text));
		let n = 0;
		for (let i = 0; i + 2 < items.length; i++) {
			if (!is(items[i], open) || bare(items[i].blackAfter) || !is(items[i + 1], pic) || !is(items[i + 2], link)) continue;
			const p = items[i + 1], l = items[i + 2], target = l.block?.links?.[0]?.target;
			if (!target || !p.block) continue;
			const named = is(items[i + 3], label) && bare(items[i + 3].blackAfter);
			const host = named ? items[i + 3] : l;
			const words = bare(host.blackAfter).replace(/^:\s*/, "");
			const img = normaliser.Parse("[image] "), bod = normaliser.Parse("[body] ");
			p.text = "[image]"; p.parse = img;
			host.text = "[body]"; host.parse = bod; host.blackAfter = words;
			host.block = { ...host.block, text: words, links: [{ text: words, target }] };
			items.splice(i, 4 - (named ? 0 : 1), p, host);
			n++; i++;
		}
		if (n) run?.AddNote?.("info", "InteractiveScanner", n + " picture(s) typed as a link read as the picture and its linked label (linked_picture).");
		return n;
	}

	/**
	 * A NOTE ON THE UPLOAD BUTTON'S OWN LINE IS NOT A SECOND BUTTON: «[Button] Go to dropbox [Dropbox to trigger engagement]». The note names the
	 * dropbox, so it opened an upload box of its own and the page showed the button twice. It reads as the engagement mark the writers
	 * type on the same buttons (opener_rule.upload_note_on_button; env UPNOTEBTN_OFF).
	 */
	static #uploadNoteOnButton(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.upload_note_on_button;
		if (!cfg || cfg.enabled === false || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "UPNOTEBTN_OFF"]) return 0;
		const box = new RegExp(cfg.dropbox_pattern, "i"), mark = normaliser.Parse(cfg.read_as);
		let n = 0;
		for (let i = 1; i < items.length; i++) {
			const x = items[i], b = items[i - 1];
			if (x?.type !== "tag" || b?.type !== "tag" || !x.block || x.block !== b.block || x.consumedBy !== undefined || String(x.blackAfter ?? "").trim()) continue;
			if (b.parse?.primary?.tag !== "button" || !box.test(String(b.blackAfter ?? "")) || !box.test(String(x.text ?? ""))) continue;
			if (x.parse?.primary?.directive !== "INTERACTIVE" || /^\W*(?:add |insert )?button\b/i.test(String(x.text).replace(/\[\/?RED TEXT\]/g, ""))) continue;
			x.text = cfg.read_as; x.parse = mark; n++;
		}
		if (n) run?.AddNote?.("info", "InteractiveScanner", n + " note(s) naming the dropbox on the upload button's own line read as that button's mark (upload_note_on_button).");
		return n;
	}

	/**
	 * A CHARACTER'S SPEECH BUBBLE BETWEEN THE WIDGET'S TAG AND ITS DATA: «[Activity 1A] [drag and drop]», «[H3] Fact or fiction?», «[insert kea]
	 * [kea speech bubble] Do you know …?», then the words and the table to sort. The bubble is a widget of its own, so it ended the drag and
	 * drop empty and the table left the box. The widget's tag moves below the bubble (opener_rule.character_before_data; env CHARLEAD_OFF).
	 */
	static #characterBeforeData(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.character_before_data;
		if (!cfg || cfg.enabled === false || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "CHARLEAD_OFF"]) return 0;
		const R = (k) => new RegExp(cfg[k], "i"), bubble = R("bubble_pattern"), end = R("bubble_end_pattern"), skip = R("skip_pattern"), act = R("activity_pattern");
		const types = new Set(cfg.widget_tags ?? []), lead = new Set(cfg.lead_tags ?? []), stop = new Set(cfg.data_stop_tags ?? []);
		const bare = (t) => String(t ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\s+/g, " ").trim();
		const tag = (x) => (x?.type === "tag" ? String(x.parse?.primary?.tag ?? "").toLowerCase() : "");
		let n = 0;
		for (let i = 0; i + 2 < items.length; i++) {
			const it = items[i];
			if (it.consumedBy !== undefined || !types.has(tag(it)) || skip.test(bare(it.text)) || bubble.test(bare(it.text))) continue;
			// the lines between the tag and the bubble: a title and a sentence or two, nothing else
			let b = i + 1;
			while (b < items.length && b <= i + (cfg.max_lead ?? 3) && items[b].consumedBy === undefined && !bubble.test(bare(items[b].text)) && (lead.has(tag(items[b])) || (items[b].type === "black" && !bare(items[b].text)))) b++;
			const sb = items[b];
			if (!sb || sb.consumedBy !== undefined || sb.type !== "tag" || !bubble.test(bare(sb.text)) || end.test(bare(sb.text)) || !bare(sb.blackAfter)) continue;
			let e = b;
			for (let k = b + 1; k < items.length && k <= b + (cfg.max_bubble ?? 3); k++) if (items[k].type === "tag" && end.test(bare(items[k].text))) { e = k; break; }
			// the widget's own words must follow: something before the next activity, widget or section heading
			let data = false;
			for (let k = e + 1; k < items.length && k <= e + (cfg.data_window ?? 8); k++) {
				const x = items[k], d = x.parse?.primary?.directive;
				if (x.type === "table") { data = true; break; }
				if (x.type === "tag" && (d === "INTERACTIVE" || d === "PAGE_BOUNDARY" || stop.has(tag(x)))) { data = data || types.has(tag(x)); break; }
				if (x.type === "black" && bare(x.text) || d === "SUBTAG") data = true;
			}
			if (!data) continue;
			// the bubble's own closing tag would close the activity's box before the widget: it is read as the form that ends the bubble only
			if (e > b && items[e].parse?.primary?.directive === "CONTAINER_CLOSE" && cfg.closer_text) { const t = /\bkea\b/i.test(bare(sb.text)) ? cfg.closer_text.replace("[", "[kea ") : cfg.closer_text; items[e].text = t; items[e].parse = normaliser.Parse(t); }
			// the instruction and a note to the supervisor between the bubble and the widget's table are the activity's lines: the tag goes below them
			let t = e + 1;
			while (t < items.length && t <= e + (cfg.max_lines_to_table ?? 4) && items[t].type === "tag" && (cfg.lines_to_table_tags ?? []).includes(tag(items[t]))) t++;
			if (t > e + 1 && items[t]?.type === "table" && items.slice(e + 1, t).some((x) => tag(x) === (cfg.lines_to_table_need ?? "supervisor note"))) {
				// «which of these sentences are fact and which are fiction? Drag them to the right box» over «Fact ║ Fiction»: the headings the
				// instruction names are the boxes of a sort, not its first pair
				const row = (items[t].block?.rows ?? [])[0], said = items.slice(e + 1, t).map((x) => bare(x.blackAfter)).join(" ").toLowerCase();
				const heads = Array.isArray(row) ? row.map((c) => bare(c).replace(/\*/g, "").trim()) : [];
				if (cfg.named_columns_cue && new RegExp(cfg.named_columns_cue, "i").test(said) && heads.length > 1
					&& heads.every((h) => h && h.split(" ").length <= 3 && new RegExp("(?:^|[^\\p{L}])" + h.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?:$|[^\\p{L}])", "u").test(said)))
					items[t].block.rows[0] = heads.map((h) => "\u{1f534}[RED TEXT] [column title] [/RED TEXT]\u{1f534}" + h);
				e = t - 1;
			}
			sb._characterLead = true;
			let w = it;
			const m = bare(it.text).match(act);
			if (m) {
				// «[Activity 1A] [drag and drop]» in one span: the activity stays, the widget's own tag goes down
				const own = normaliser.Parse(m[1]), rest = normaliser.Parse(m[2]);
				if (own?.primary?.tag !== "activity" || !types.has(String(rest?.primary?.tag ?? "").toLowerCase())) continue;
				w = { ...it, text: m[2], parse: rest, blackAfter: "", block: it.block && typeof it.block === "object" ? { ...it.block, text: m[2] } : it.block };
				it.text = m[1]; it.parse = own;
				items.splice(e + 1, 0, w);
			} else {
				items.splice(i, 1);
				items.splice(e, 0, w);
			}
			w._belowCharacter = true;
			n++; i = e;
		}
		if (n) run?.AddNote?.("info", "InteractiveScanner", n + " widget tag(s) read below the character's speech bubble typed before its data (character_before_data).");
		return n;
	}

	/** The address a writer types in a red link tag inside a cell («YouthLaw [hyperlink https://…] can …») → the words before it carry it. */
	static #cellLinkTags(seg, cfg) {
		const re = new RegExp(cfg.pattern, "giu"), lab = new RegExp(cfg.label_pattern, "u");
		const links = [];
		let out = "", last = 0, m;
		while ((m = re.exec(seg)) !== null) {
			const before = seg.slice(last, m.index).replace(/\s+$/, "");
			const l = before.replace(/\*\*/g, "").match(lab);
			if (!l) return null;                                       // no name before the address: the line is left as typed
			links.push({ text: l[1], target: m[1] });
			const rest = seg.slice(m.index + m[0].length);
			out += before + (/^\s*[\p{L}\p{N}(]/u.test(rest) ? " " : "");
			last = m.index + m[0].length + (rest.length - rest.replace(/^\s+/, "").length);
		}
		return links.length ? { text: out + seg.slice(last), links } : null;
	}

	/**
	 * A TABLE OF TITLE CELLS BESIDE THEIR TEXTS under the writer's [accordion] (ENGC204, ENGS401), read only where the builder's own table
	 * reading stops: a title over its word limit, a bulleted title, a row of red column labels, a video in a text.
	 * Data table_cell_accordion.title_cells; env ACCTITLECELLS_OFF. Returns a Map number → {title, body}, or null.
	 */
	static #titleCellPanels(block, cfg, brk) {
		const c = cfg.title_cells;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env || "ACCTITLECELLS_OFF"])) return null;
		const bare = (s) => String(s ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\s+/g, " ").trim();
		const black = (s) => String(s ?? "").replace(/\u{1f534}\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/\s+/g, " ").trim();
		let rows = (block?.rows ?? []).map((r) => (r ?? []).map((x) => String(x ?? ""))).filter((r) => r.some((x) => bare(x)));
		const labelRe = new RegExp(c.label_pattern, "i");
		let need = false;
		if (rows.length > 1 && rows[0].every((x) => !bare(x) || (!black(x) && labelRe.test(bare(x))))) { rows = rows.slice(1); need = true; }
		if (rows.length < (c.min_rows ?? 2)) return null;
		const out = new Map();
		for (const r of rows) {
			const cells = r.filter((x) => bare(x));
			if (cells.length !== 2 || !bare(r[0])) return null;
			const [a, b] = cells;
			if (/\[RED TEXT\]/.test(a) || a.trim().includes("\n") || a.trim().split(brk).filter((s) => s.trim()).length !== 1 || /https?:/.test(a)) return null;
			let title = a.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
			if (/^•\s*/.test(title)) { title = title.replace(/^•\s*/, ""); need = true; }
			title = title.replace(/\s*:$/, "");
			const words = title.split(" ").length;
			if (!title || words > (c.max_title_words ?? 16) || bare(b).length < title.length * (c.min_text_ratio ?? 1)) return null;
			if (words > (c.builder_title_words ?? 10) || new RegExp(c.rich_pattern, "i").test(b)) need = true;
			out.set(out.size + 1, { title, body: b.split(brk).map((s) => s.trim()).filter((s) => s) });
		}
		return need ? out : null;
	}

	static #tableCellAccordions(items, normaliser, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.table_cell_accordion;
		if (!cfg || cfg.enabled === false || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "ACCTABLECELL_OFF"]) return 0;
		if (typeof PageSplitter === "undefined" || typeof PageSplitter.BuildItemStream !== "function") return 0;
		const openers = new Set((cfg.opener_tags ?? ["accordion"]).map((t) => String(t).toLowerCase()));
		const titleRe = new RegExp(cfg.title_pattern, "i"), textRe = new RegExp(cfg.text_pattern, "i");
		const brk = cfg.cell_line_break ?? " / ";
		const RED = /^\s*\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}\s*/u;
		const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
		let n = 0;
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (it.type !== "tag" || it.consumedBy !== undefined) continue;
			if (!openers.has(String(it.parse?.primary?.tag || "").toLowerCase())) continue;
			if (/\d/.test(clean(it.text).replace(/\u{1f534}|\[\/?RED TEXT\]/gu, ""))) continue;   // a numbered member, not the opener
			if (clean(it.blackAfter)) continue;
			let t = i + 1;
			while (t < items.length && items[t].type === "black" && !clean(items[t].text)) t++;
			const tbl = items[t];
			if (!tbl || tbl.type !== "table" || tbl.consumedBy !== undefined) continue;
			const panels = new Map();
			let ok = true;
			// a row of titles («[accordion tab 1] / Where it is ║ …») over a row of untagged texts: each text is the panel of the title above it
			const tr = cfg.title_row_over_texts;
			const trOn = tr && tr.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[tr.env || "ACCTITLEROW_OFF"]);
			let above = [];
			for (const row of (tbl.block?.rows ?? [])) {
				const here = [];
				for (const [ci, cell] of (row ?? []).entries()) {
					const raw = String(cell ?? "");
					if (!clean(raw.replace(/\u{1f534}|\[\/?RED TEXT\]/gu, ""))) continue;
					const m = raw.match(RED);
					const tag = m ? clean(m[1]) : "";
					const tm = tag.match(textRe), hm = tm ? null : tag.match(titleRe);
					if (!tm && !hm) {
						const up = trOn && !m ? panels.get(above[ci]) : null;
						if (up && up.title && !up.body.length) { up.body.push(...raw.split(brk).map((s) => s.trim()).filter((s) => s)); continue; }
						ok = false; break;
					}
					const num = parseInt(tm ? (tm[1] ?? tm[2]) : hm[1], 10);
					const segs = raw.slice(m[0].length).replace(/^\/\s*/, "").split(brk).map((s) => s.trim()).filter((s) => s);
					const p = panels.get(num) ?? { title: null, body: [] };
					if (hm) {
						if (p.title !== null) { ok = false; break; }
						p.title = (segs.shift() ?? "").replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
						p.body.push(...segs);
						if (p.title && !p.body.length) here[ci] = num;
					} else p.body.push(...segs);
					panels.set(num, p);
				}
				if (!ok) break;
				above = here;
			}
			// a title cell beside its text, with no tag of its own, where the builder's own table reading stops (title_cells; env ACCTITLECELLS_OFF)
			const titled = !ok || !panels.size ? this.#titleCellPanels(tbl.block, cfg, brk) : null;
			if (titled) { ok = true; panels.clear(); for (const [k, v] of titled) panels.set(k, v); }
			if (!ok || panels.size < (cfg.min_panels ?? 1)) continue;
			const nums = [...panels.keys()].sort((a, b) => a - b);
			if (nums.some((v, j) => v !== j + 1)) continue;
			if (nums.some((v) => !panels.get(v).title || !panels.get(v).body.length)) continue;
			const out = [];
			for (const v of nums) {
				const parsed = normaliser.Parse(`[accordion ${v}] `);
				if (parsed?.primary?.tag !== "accordion") { ok = false; break; }
				const p = panels.get(v);
				out.push({ type: "tag", text: `[accordion ${v}]`, parse: parsed, blackAfter: p.title, block: tbl.block, _tableCell: true });
				const lt = cfg.cell_link_tags;
				const ltOn = lt && lt.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[lt.env || "ACCCELLURL_OFF"]);
				const made = PageSplitter.BuildItemStream(p.body.map((s) => {
					const w = ltOn ? this.#cellLinkTags(s, lt) : null;
					return { kind: "para", text: w ? w.text : s, links: [...(tbl.block?.links ?? []), ...(w ? w.links : [])], wtPage: tbl.block?.wtPage, list: "", listLevel: 0 };
				}), normaliser);
				// CLEAN PANELS ONLY: a writer's note or instruction inside a panel («[Audioplayer] for [Audiovisual item 76]») is
				// read by the panel walk as a note it does not show — such a table stays whole on the hand-off page
				const allowedT = new Set((cfg.panel_tags ?? []).map((s) => String(s).toLowerCase()));
				const okText = cfg.panel_tag_text;
				const okRe = okText && okText.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[okText.env || "ACCCELLCAPTION_OFF"]) ? new RegExp(okText.pattern, "i") : null;
				const bad = cfg.clean_panels_only === false ? null : made.find((x) => x.type === "tag" && !(okRe && okRe.test(clean(x.text))) && (!x.parse?.primary || x.parse?.class === "instruction"
					|| x.parse?.class === "noise" || x.parse?.instructionFragment
					|| (allowedT.size && x.parse.primary.directive !== "INLINE" && !allowedT.has(String(x.parse.primary.tag || "").toLowerCase()))));
				if (bad) {
					run?.AddNote?.("info", "InteractiveScanner", `an accordion typed as a table of numbered cells left as it is: «${clean(bad.text)}» (${bad.parse?.primary?.tag ?? "no tag"}) inside a panel would be lost (table_cell_accordion.clean_panels_only).`);
					ok = false; break;
				}
				out.push(...made);
			}
			if (!ok) continue;
			let a = t + 1;
			while (a < items.length && items[a].type === "black" && !clean(items[a].text)) a++;
			// the writer's own closer, or the next numbered panel typed after the table («[Accordion 2] …»), keeps it open
			const closed = items[a]?.type === "tag" && (items[a].parse?.primary?.directive === "CONTAINER_CLOSE"
				|| openers.has(String(items[a].parse?.primary?.tag || "").toLowerCase()));
			if (!closed) {
				const cl = normaliser.Parse("[end accordion] ");
				if (cl?.primary?.directive === "CONTAINER_CLOSE") out.push({ type: "tag", text: "[end accordion]", parse: cl, blackAfter: "", block: tbl.block, _tableCell: true });
			}
			items.splice(t, 1, ...out);
			run?.AddNote?.("info", "InteractiveScanner", `an accordion typed as a table of ${nums.length} numbered cells, «${nums.map((v) => panels.get(v).title).join("», «")}», unfolded into its panels (table_cell_accordion).`);
			n++;
			i = t + out.length - 1;
		}
		return n;
	}

	/**
	 * THE ACTIVITY NUMBER TYPED BESIDE A QUIZ TAG («[MTK quiz, …] 3C», «4D [MTK quiz …]», «[MTK quiz] 4D Fair tests») opens that
	 * numbered box in front of the quiz, headed by the words after the number when there are any. A quiz tag straight after an activity
	 * tag, or whose number an activity tag of the page already carries, stays as it is.
	 * Data opener_rule.id_heading_opener.numbered_quiz; env QUIZNUMBOX_OFF. Returns the number of boxes opened.
	 */
	static #numberedQuizOpeners(items, normaliser, run, page, reoMode) {
		const c = DataService.Data.BoundaryBank?._meta?.opener_rule?.id_heading_opener?.numbered_quiz;
		if (!c || c.enabled === false || reoMode || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[c.env || "QUIZNUMBOX_OFF"]) return 0;
		const tagRe = new RegExp(c.in_tag_pattern, "i"), tailRe = new RegExp(c.after_tag_pattern), questionRe = new RegExp(c.question_pattern, "i"), lead = new Set(c.lead_tags);
		const isOpener = (x) => x?.type === "tag" && x.parse?.primary?.tag === "activity" && x.parse.primary.directive === "CONTAINER_OPEN";
		let n = 0;
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (it.type !== "tag" || it.consumedBy !== undefined || it.parse?.primary?.tag !== "mtk quiz") continue;
			const red = String(it.text ?? "").match(tagRe);
			const tail = String(it.blackAfter ?? "").replace(/\*/g, "").replace(/\s+/g, " ").trim();
			const black = red ? null : tail.match(tailRe);
			const id = red ? (red[1] ?? red[2]) : black?.[1];
			// the quiz tag over a title heading, after an activity that already has its widget: the quiz is the next activity (heading_title)
			{
				const h = c.heading_title;
				let hx = i + 1;
				while (hx < items.length && items[hx].type === "black" && !String(items[hx].text ?? "").trim()) hx++;
				const title = String(items[hx]?.blackAfter ?? "").replace(/\*/g, "").trim();
				if (h && h.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[h.env || "QUIZHEADBOX_OFF"])
					&& (h.tags ?? []).includes(items[hx]?.parse?.primary?.tag) && items[hx].consumedBy === undefined && title && !title.includes("\n")) {
					let op = i - 1, widget = false;
					while (op >= 0 && !isOpener(items[op]) && !["PAGE_BOUNDARY", "CONTAINER_CLOSE"].includes(items[op].parse?.primary?.directive)) { if (items[op].parse?.primary?.directive === "INTERACTIVE") widget = true; op--; }
					const parse = op >= 0 && isOpener(items[op]) && widget ? normaliser.Parse(`[Activity${id ? " " + id : ""}] `) : null;
					if (parse?.primary?.tag === "activity" && !items.some((x) => id && isOpener(x) && (x.parse.numbers ?? []).some((v) => String(v).toUpperCase() === id))) {
						if (red) it.text = String(it.text).replace(tagRe, (m) => m.replace(id, "")).trim();
						let to = hx + 1;
						for (; to < items.length; to++) {
							const x = items[to], p = x.parse?.primary, words = String(x.type === "black" ? x.text : x.blackAfter ?? "").replace(/\*/g, "").trim();
							if (x.consumedBy !== undefined || questionRe.test(words) || x.type === "table") break;
							if (h.pass && x.type === "tag" && new RegExp(h.pass, "i").test(String(x.text ?? ""))) continue;   // the box the learner types in stands among the words
							if (x.type !== "black" && !(x.type === "tag" && p?.directive === "ELEMENT" && lead.has(p.tag))) break;
						}
						it._numberedQuizTag = true;
						items.splice(i, to - i, { type: "tag", text: `[Activity${id ? " " + id : ""}]`, parse, blackAfter: title, block: it.block, _numberedQuiz: true }, ...items.slice(hx + 1, to), it);
						i = to - (hx - i);
						n++;
						continue;
					}
				}
			}
			if (!id) continue;
			let pv = i - 1;
			while (pv >= 0 && items[pv].type === "black" && !String(items[pv].text ?? "").trim()) pv--;
			if (isOpener(items[pv]) || items.some((x) => isOpener(x) && (x.parse.numbers ?? []).some((v) => String(v).toUpperCase() === id))) continue;
			// a title heading typed under the tag is another form: the quiz and its heading stay as they are
			let nx = i + 1;
			while (nx < items.length && items[nx].type === "black" && !String(items[nx].text ?? "").trim()) nx++;
			if (/^h[1-6]$/.test(String(items[nx]?.parse?.primary?.tag ?? ""))) continue;
			const parse = normaliser.Parse(`[Activity ${id}] `);
			if (parse?.primary?.tag !== "activity") continue;
			if (red) it.text = String(it.text).replace(tagRe, (m) => m.replace(id, "")).trim();
			else it.blackAfter = "";
			// the instruction lines typed under the tag, then a table holding the questions, stand before the quiz button
			let to = i + 1;
			for (; to < items.length; to++) {
				const x = items[to], p = x.parse?.primary, words = String(x.type === "black" ? x.text : x.blackAfter ?? "").replace(/\*/g, "").trim();
				if (x.consumedBy !== undefined || questionRe.test(words)) break;
				if (x.type === "table") { if (items[to + 1]?.type !== "table") { to++; break; } continue; }
				if (x.type !== "black" && !(x.type === "tag" && (!p || (p.directive === "ELEMENT" && lead.has(p.tag))))) break;
			}
			it._numberedQuizTag = true;
			items.splice(i, to - i, { type: "tag", text: `[Activity ${id}]`, parse, blackAfter: red ? "" : black[2].trim(), block: it.block, _numberedQuiz: true }, ...items.slice(i + 1, to), it);
			i = to;
			n++;
		}
		if (n) run?.AddNote?.("info", "InteractiveScanner", `Page ${page?.lessonLabel ?? "?"}: ${n} quiz tag(s) typed beside an activity number open their own box (numbered_quiz).`);
		return n;
	}

	static #idHeadingOpeners(items, normaliser, run, page, reoMode) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.id_heading_opener;
		if (!cfg || cfg.enabled === false || reoMode || !normaliser) return 0;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "IDHEAD_OFF"]) return 0;
		const tags = new Set((cfg.heading_tags ?? ["h2", "h3", "h4", "h5"]).map((t) => String(t).toLowerCase()));
		const idRe = new RegExp(cfg.id_pattern ?? "^\\**\\s*(\\d{1,2}[A-Z])\\b[\\s.:–—-]*\\**\\s*(\\S.*)$");
		const minTitle = cfg.min_title_chars ?? 2;
		const win = cfg.same_id_window ?? 3;
		// The WORD form: `[H3] Activity 1A: Title` / `[H3] Activity 2A` (the word, then the
		// id). The digit-first id_pattern does not see it, so the heading would ship free and
		// the box never open (the gold boxes it). The word list and pattern are data
		// (opener_rule.id_heading_opener.word_form); a match with no title keeps the heading's own
		// words as the box title (the gold's h3 slot is always filled).
		const wf = cfg.word_form;
		const wfOn = wf && wf.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[wf.env || "ACTWORD_OFF"]);
		let wordRe = null;
		if (wfOn) {
			const words = (wf.words ?? ["Activity"]).map((w) => String(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
			const alt = words.map((w) => `${w[0].toUpperCase()}${w.slice(1)}|${w[0].toLowerCase()}${w.slice(1)}|${w.toUpperCase()}`).join("|");
			wordRe = new RegExp(String(wf.pattern ?? "^\\**\\s*(?:WORDS)\\s+(\\d{1,2}[A-Z])\\b\\s*\\**\\s*[:.–—-]?\\s*(.*)$").replace("WORDS", alt));
		}
		const isActOpener = (x, id) => x && x.type === "tag" && x.parse?.primary?.tag === "activity"
			&& x.parse.primary.directive === "CONTAINER_OPEN"
			&& (!id || (x.parse.numbers ?? []).some((n) => String(n).toUpperCase() === id));
		// THE JOURNAL SECTION: a free heading whose section (before the next heading / opener /
		// section marker) carries a go-to-journal [button] is an activity box in the subjects whose
		// gold boxes it (English, Leaving to Learn); in NCEA1 and Mathematics the gold is split, and
		// EXPlore's gold drops the heading. The heading is re-tagged as a bare [Activity] opener (the
		// positional letter numbers it; the heading's own words are the box title; the button becomes
		// the goJournal h4 inside the box). Data: opener_rule.id_heading_opener.journal_section   Env: JOURNALBOX_OFF
		const js = cfg.journal_section;
		const jsOn = js && js.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[js.env || "JOURNALBOX_OFF"])
			&& (js.subjects ?? []).includes(String(DataService.Data.ModuleStructureIndex?.module_meta?.[String(run?.moduleCode || "")]?.subject ?? ""));
		const jsTags = new Set((js?.heading_tags ?? ["h2", "h3", "h4"]).map((t) => String(t).toLowerCase()));
		const jsStop = new Set((js?.stop_tags ?? ["h1", "h2", "h3", "h4", "h5", "heading", "activity heading", "activity", "title bar", "lesson content"]).map((t) => String(t).toLowerCase()));
		const journalAhead = (from) => {
			const limit = Math.min(items.length, from + (js?.max_items ?? 30));
			for (let k = from; k < limit; k++) {
				const x = items[k];
				if (!x || x.consumedBy !== undefined) return false;
				if (x.type === "table") return false;                       // a table-led section is a widget's, not a journal task's
				if (x.type !== "tag") continue;
				const q = x.parse?.primary;
				if (!q) continue;
				if (q.directive === "PAGE_BOUNDARY" || q.directive === "SECTION_MARKER" || q.directive === "INTERACTIVE"
					|| q.directive === "CONTAINER_OPEN" || q.directive === "CONTAINER_CLOSE" || jsStop.has(String(q.tag || "").toLowerCase())) return false;
				if (q.tag === "button" && this.#isGoJournalButton(x)) return true;
			}
			return false;
		};
		// THE NUMBER TYPED INSIDE THE HEADING'S RED TAG («[H3] 1D» then the title in black): the number opens its box and the title heads it.
		// Straight after an activity tag the heading is that box's own title; where an activity tag with the same number follows before
		// the next heading, that tag opens the box and the title stays a plain heading. Data: id_heading_opener.red_id   Env: REDIDHEAD_OFF
		const ri = cfg.red_id;
		const riRe = ri && ri.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[ri.env || "REDIDHEAD_OFF"])
			? new RegExp(ri.pattern, "i") : null;
		const redIdHeading = (it, i, id, tail, p) => {
			let pv = i - 1;
			while (pv >= 0 && items[pv].type === "black" && !String(items[pv].text ?? "").trim()) pv--;
			if (pv >= 0 && isActOpener(items[pv], null)) return 0;
			let later = false;
			for (let k = i + 1; k < items.length; k++) {
				const q = items[k].type === "tag" ? items[k].parse?.primary : null;
				if (!q) continue;
				if (isActOpener(items[k], id)) { later = true; break; }
				if (tags.has(String(q.tag || "").toLowerCase()) || q.directive === "PAGE_BOUNDARY") break;
			}
			const text = later ? `[${String(p.tag).toUpperCase()}]` : `[Activity ${id}]`;
			const parsed = normaliser.Parse(`${text} `);
			if (!parsed?.primary) return 0;
			if (!later) it._idHeading = { level: String(p.tag).toLowerCase(), raw: it.text, tail, redId: true };
			it.text = text;
			it.parse = parsed;
			return later ? 0 : 1;
		};
		let n = 0;
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (it.type !== "tag" || it.consumedBy !== undefined || it._idHeading) continue;
			const p = it.parse?.primary;
			if (!p || p.directive !== "ELEMENT" || !tags.has(String(p.tag || "").toLowerCase())) continue;
			const tail = String(it.blackAfter ?? "").replace(/\s+/g, " ").trim();
			if (riRe && tail.length >= minTitle) {
				const rm = String(it.text ?? "").match(riRe);
				if (rm) { n += redIdHeading(it, i, rm[1].toUpperCase(), tail, p); continue; }
			}
			let m = tail.match(idRe);
			let viaWord = false;
			if (!m && jsOn && jsTags.has(String(p.tag || "").toLowerCase()) && tail.length >= minTitle && !it.parse?.instructionFragment) {
				// the previous non-blank item must not be an activity opener (that heading is the box's own title)
				let pv = i - 1;
				while (pv >= 0 && items[pv].type === "black" && !String(items[pv].text ?? "").trim()) pv--;
				const prevOpener = pv >= 0 && isActOpener(items[pv], null);
				// A heading typed on the SAME line as another heading — a side-by-side caption row
				// ("[H3] Picture A     [H3] Picture B", XGF9003 5C) — captions the open activity's own
				// two-column content; it is never a journal section's title (the gold keeps the row and its
				// journal call inside the writer's box). Data journal_section.not_side_by_side;
				// env SBSHEAD_OFF (shared with container_auto_close.activity_close_before.side_by_side_headings_stay).
				const sbsRow = js?.not_side_by_side === true && it.block
					&& !(typeof process !== "undefined" && process.env && process.env.SBSHEAD_OFF)
					&& items.some((x) => x !== it && x.type === "tag" && x.block === it.block
						&& /^h[1-6]$|^heading$/.test(String(x.parse?.primary?.tag || "").toLowerCase()));
				if (!prevOpener && !sbsRow && journalAhead(i + 1)) {
					const parsedJ = normaliser.Parse("[Activity] ");
					if (parsedJ && parsedJ.primary?.tag === "activity") {
						it._idHeading = { level: String(p.tag).toLowerCase(), raw: it.text, tail, journalSection: true };
						it.text = "[Activity]";
						it.parse = parsedJ;
						it.blackAfter = tail.replace(/\*/g, "").trim();
						n++;
					}
					continue;
				}
			}
			if (!m && wordRe) {
				m = tail.match(wordRe);
				if (!m && wf.embedded !== false) {
					// the word form typed INSIDE the red span — `🔴[H2] Activity 1A🔴 Title` (EXPFUN02,
					// MXFU302) or `🔴[H2] Activity 1A: Title🔴` (SSFUN07): the embedded text (original
					// case) joined to the black tail is the same heading
					const emb = String(normaliser.RenderText(it.text) ?? "").replace(/\s+/g, " ").trim();
					if (emb) m = [emb, tail].filter(Boolean).join(" ").match(wordRe);
				}
				viaWord = !!m;
			}
			if (!m) continue;
			const id = m[1].toUpperCase();
			// a dimension word («3D Shapes») is no activity number unless the page also types a sibling id of its own
			// digit (3A / 3B) (id_heading_opener.not_dimension_ids; env DIMENSIONID_OFF)
			const _nd = cfg.not_dimension_ids;
			if (_nd && _nd.enabled !== false && !viaWord && (_nd.ids ?? []).includes(id)
				&& !(typeof process !== "undefined" && process.env && process.env[_nd.env || "DIMENSIONID_OFF"])
				&& !items.some((x) => x !== it && x.type === "tag" && (() => {
					const q = String(x.blackAfter ?? "").replace(/\s+/g, " ").trim().match(idRe);
					return !!q && q[1][0] === id[0] && q[1].toUpperCase() !== id && !_nd.ids.includes(q[1].toUpperCase());
				})())) continue;
			let title = m[2].replace(/\*/g, "").trim();
			// the word form with nothing after the id (`[H3] Activity 2A`): the heading's own words
			// are the box title (title_fallback "heading"; any other value skips the heading)
			const wordFallback = viaWord && title.length < minTitle && (wf.title_fallback ?? "heading") === "heading";
			if (wordFallback) title = tail.replace(/\*/g, "").trim();
			if (title.length < minTitle) continue;
			// "2D shapes" / "3D printing" are dimension words, not ids (as in MXDB102 lesson 1):
			// the writer's activity title starts with a capital / digit / quote / bracket
			if ((cfg.exclude_ids ?? []).map((x) => String(x).toUpperCase()).includes(id)) continue;
			if (!new RegExp(cfg.title_start_pattern ?? "^[A-Z0-9\"'‘“(\[]").test(title)) continue;
			let clash = false;
			for (let k = Math.max(0, i - win); k <= Math.min(items.length - 1, i + win); k++) {
				if (k !== i && isActOpener(items[k], id)) { clash = true; break; }
			}
			if (clash) continue;
			const parsed = normaliser.Parse(`[Activity ${id}] `);
			if (!parsed || parsed.primary?.tag !== "activity") continue;
			it._idHeading = { level: String(p.tag).toLowerCase(), raw: it.text, tail, wordForm: viaWord };
			it.text = `[Activity ${id}]`;
			it.parse = parsed;
			it.blackAfter = title;
			n++;
		}
		if (n && run && typeof run.AddNote === "function") {
			run.AddNote("info", "InteractiveScanner",
				`Page ${page?.lessonLabel ?? "?"}: ${n} id-carrying heading(s) re-tagged as [Activity N] openers (opener_rule.id_heading_opener).`);
		}
		return n;
	};

	static #swallowMembers(bundle, items, startJ, headingTerminates, absolute, run, normaliser = null) {
		// an upload area opened by a listed alias («[Check in] Where ākonga can upload …») takes no member — its whole
		// request sits inside its own red bracket (member_rule.dropbox_never_merges.release_lead.opener_takes_no_members; env DBXLEAD_OFF)
		{
			const rl = DataService.Data.BoundaryBank?._meta?.member_rule?.dropbox_never_merges?.release_lead;
			const op = bundle?.memberItems?.[0];
			if (rl && rl.enabled !== false && rl.opener_takes_no_members === true && op?.type === "tag"
				&& (rl.follower_aliases ?? []).includes(String(op.parse?.primary?.alias ?? "").toLowerCase())
				&& !(typeof process !== "undefined" && process.env && process.env[rl.env || "DBXLEAD_OFF"])) return startJ;
		}
		// THE DROPBOX TYPED AS THE ACTIVITY TAG'S SECOND BRACKET TAKES NO MEMBER («[Activity 6C][Dropbox activity] Building your script»):
		// the dropbox is the activity's modifier, so the activity's own [body] lines and widgets after it are the page's, not the upload
		// area's (member_rule.dropbox_never_merges.release_lead.activity_tag_opener; env DBXACTLEAD_OFF)
		{
			const rl = DataService.Data.BoundaryBank?._meta?.member_rule?.dropbox_never_merges?.release_lead;
			const at = rl?.activity_tag_opener;
			const op = bundle?.memberItems?.[0];
			if (at && at.enabled !== false && at.opener_pattern && op?.type === "tag"
				&& !(typeof process !== "undefined" && process.env && process.env[at.env || "DBXACTLEAD_OFF"])
				&& new RegExp(at.opener_pattern, "i").test(String(op.text ?? ""))) return startJ;
		}
		// a page boundary the splitter consumed (a single-file page's [End page]) still ends the capture: the first content
		// item after it carries the boundary (opener_rule.page_boundary_stop; env OPENERPAGE_OFF)
		const _pbsM = DataService.Data.BoundaryBank?._meta?.opener_rule?.page_boundary_stop;
		const _pbsMOn = !!_pbsM && _pbsM.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[_pbsM.env || "OPENERPAGE_OFF"]);
		// a DROPBOX-opened capture (the student upload area — never a widget) takes only what its upload box can release: the
		// walk ends at the first member the upload box would refuse (a heading, a table, a picture, another widget, any other
		// button), so the box builds the upload button and the activity after the marker renders as the page's content
		// (member_rule.dropbox_never_merges.opener_stops; env DBXSTOP_OFF)
		let _dbxStop = false, _ddTpl = null;
		{
			const os = DataService.Data.BoundaryBank?._meta?.member_rule?.dropbox_never_merges?.opener_stops;
			if (os && os.enabled !== false && bundle?.type === "dropDown"
				&& !(typeof process !== "undefined" && process.env && process.env[os.env || "DBXSTOP_OFF"])) {
				_ddTpl = DataService.Data.EmitTemplates?.interactive_builders?.dropDown ?? {};
				const delims = _ddTpl.delimiter_tags ?? ["dropdown"];
				const op = (bundle.memberItems ?? []).find((m) => m?.type === "tag" && delims.includes(m.parse?.primary?.tag));
				const own = String(op?.text ?? "");
				// the dropbox marker OPENS the capture (its first member) — an activity-owned capture keeps its walk
				_dbxStop = !!op && op === (bundle.memberItems ?? []).find(Boolean)
					&& new RegExp(_ddTpl.opener_deny_pattern ?? "drop\\s*box", "i").test(own)
					&& !new RegExp(_ddTpl.upload_box?.opener_exclude_pattern ?? "\\balert\\b", "i").test(own)
					// an opener that also names another widget («[Go to dropbox] [button modal] How to use …») keeps its capture
					&& !(os.foreign_widget_pattern && new RegExp(os.foreign_widget_pattern, "i").test(own));
			}
		}
		let j = startJ;
		for (; j < items.length; j++) {
			if (items[j]._endsWidget) break;	// the lesson goes on at an «[Activity embedded]» sentence (opener_rule.embedded_sentence)
			const next = items[j];
			// «[end italics]» closes the writer's own mark, not the widget: it stays a member and the panel goes on
			// (member_rule.format_close_member; env ACCFORMATMEM_OFF)
			{
				// …and in a quiz, where the question is the words in italics (member_rule.quiz_format_close_member; env QUIZFORMATMEM_OFF)
				const mr = DataService.Data.BoundaryBank._meta.member_rule;
				if ([mr.format_close_member, mr.quiz_format_close_member].some((fc) => fc && fc.enabled !== false && (fc.types ?? []).includes(bundle.type) && next?.type === "tag"
					&& (fc.tags ?? []).includes(next.parse?.primary?.tag)
					&& !(typeof process !== "undefined" && process.env && process.env[fc.env ?? "ACCFORMATMEM_OFF"]))) {
					this.#collectMember(bundle, next, run);
					continue;
				}
			}
			if (_dbxStop && !InteractiveBuilder.UploadBoxMemberOk(next, _ddTpl)) {
				run?.AddNote?.("info", "InteractiveScanner", `dropbox upload area: the capture ends before «${String(next.blackAfter || next.text || "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim().slice(0, 60)}» — the activity after the marker stays on the page (opener_stops).`);
				// the writer's own dropbox [button] further down the same activity is the activity's upload button: the marker
				// builds no second one (opener_stops.defer_to_writer_button)
				const dw = DataService.Data.BoundaryBank?._meta?.member_rule?.dropbox_never_merges?.opener_stops?.defer_to_writer_button;
				if (dw && dw.enabled !== false) {
					const stops = new Set(dw.stop_tags ?? []);
					const btnRe = new RegExp(dw.button_label_pattern ?? "drop\\s*-?\\s*box", "i");
					for (let k = j; k < items.length; k++) {
						const x = items[k];
						if (!x || x.type !== "tag") continue;
						const pt = String(x.parse?.primary?.tag ?? ""), dir = x.parse?.primary?.directive;
						// «[Button] [Dropbox] Upload to lesson dropbox.» — a button bracket naming the dropbox, whichever tag it resolves to
						const btnShaped = pt === "button" || /\[\s*(?:add\s+)?button\b/i.test(String(x.text ?? ""));
						if (btnShaped && btnRe.test(`${x.text ?? ""} ${x.blackAfter ?? ""}`)) { bundle._dbxDeferred = true; break; }
						if (dir === "PAGE_BOUNDARY" || dir === "CONTAINER_CLOSE" || stops.has(pt)) break;
					}
				}
				break;
			}
			// THE LEARNER'S TEXT AFTER A RUN OF VIDEOS ENDS A VIDEO SLIDESHOW (member_rule.video_slides_text_ends; env VIDTAILTEXT_OFF)
			{
				const vt = DataService.Data.BoundaryBank?._meta?.member_rule?.video_slides_text_ends;
				if (vt && vt.enabled !== false && j > startJ && (vt.types ?? []).includes(bundle.type)
					&& !(typeof process !== "undefined" && process.env && process.env[vt.env ?? "VIDTAILTEXT_OFF"])
					&& next.type === "black" && /[A-Za-z\u00C0-\u024F]{2,}/.test(String(next.text ?? "").replace(/https?:\/\/\S+/g, ""))) {   // a bare address is no learner text
					const urlRe = new RegExp(vt.url_pattern ?? "youtu\\.?be|youtube\\.com|vimeo\\.com", "i");
					const vtags = vt.video_tags ?? ["video"];
					let vids = 0, other = false;
					for (const m of bundle.memberItems ?? []) {
						if (m?.type === "black" && !String(m.text ?? "").trim()) continue;
						if (m?.type === "tag" && [bundle.canonTag, bundle.type].includes(m.parse?.primary?.tag) && !String(m.blackAfter ?? "").trim()) continue;   // its own opener
						if (m?.type === "tag" && vtags.includes(String(m.parse?.primary?.tag ?? "")) && urlRe.test(`${m.blackAfter ?? ""} ${m.text ?? ""}`)) { vids++; continue; }
						other = true; break;
					}
					if (!other && vids >= (vt.min_videos ?? 2)) {
						run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: the slideshow of ${vids} videos ends before the learner's text «${String(next.text ?? "").trim().slice(0, 60)}»`);
						if (bundle.activityOwner) bundle._postTableResume = true;
						break;
					}
				}
			}
			// the quiz of a box numbered from its tag stands after its question table (id_heading_opener.numbered_quiz; env QUIZNUMBOX_OFF)
			if (next._numberedQuizTag) { if (bundle.activityOwner) bundle._postTableResume = true; break; }
			// THE WRITER'S PLAIN TEXT AFTER AN UNNAMED ACTIVITY'S TABLE (member_rule.plain_text_resumes; env PLAINRESUME_OFF), and the text a
			// note asks to embed (member_rule.embed_text_request; env PLAINRESUME_OFF), are page text: the walk ends, an owned box stays open
			if (j > startJ && (this.#plainTextResumes(bundle, items, j, absolute) || this.#embedTextStart(bundle, items, j))) {
				run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: the capture ends before the writer's own text «${String(next.text || "").trim().slice(0, 60)}»`);
				if (bundle.activityOwner) bundle._postTableResume = true;
				break;
			}
			// THE ANSWERS UNDER THEIR OWN WORD END THE ACTIVITY (interactive_builders.unclassified.answers_given.ends_box; env ANSWERSGIVEN_OFF)
			if (j > startJ && this.#afterAnswers(bundle, items, j, startJ)) {
				run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: the capture ends at its answers`);
				break;
			}
			// THE LEARNER'S TEXT AFTER A LINK-ONLY CAPTURE IS PAGE TEXT (member_rule.link_tail_terminates; env LINKTAIL_OFF)
			if (j > startJ && this.#linkTailStart(bundle, items, j)) {
				run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: the link-only capture ends before the learner's text «${String(next.blackAfter || next.text || "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim().slice(0, 60)}» (link_tail_terminates).`);
				// an owned box stays open: its learner text renders inside the activity, after the box (activity_owned)
				if (bundle.activityOwner) {
					bundle._postTableResume = true;
					// the writer's go-to-journal button is the held box's last child: what follows it is page text again
					const _ao = DataService.Data.BoundaryBank?._meta?.member_rule?.link_tail_terminates?.activity_owned;
					const _gjRe = new RegExp(_ao?.journal_pattern ?? "go\\s+to\\s+(?:your\\s+)?journal", "i");
					for (let k = j; k < Math.min(items.length, j + 30); k++) {
						const x = items[k], d = x?.parse?.primary?.directive, t = String(x?.parse?.primary?.tag ?? "");
						if (k > j && x?.type === "tag" && (d === "INTERACTIVE" || d === "PAGE_BOUNDARY" || d === "CONTAINER_CLOSE"
							|| d === "SECTION_MARKER" || t === "activity" || /^h[1-3]$/.test(t))) break;
						if (x?.type === "tag" && _gjRe.test(`${x.text ?? ""} ${x.blackAfter ?? ""}`)) {
							if (items[k + 1]) items[k + 1]._heldBoxCloseBefore = true;
							break;
						}
					}
				}
				break;
			}
			if (_pbsMOn && next._afterPageBoundary === true && j > startJ) {
				run?.AddNote?.("info", "InteractiveScanner",
					`${bundle.activityId ? "Activity " + bundle.activityId : bundle.type}: the capture ends at the page boundary before «${String(next.blackAfter || next.text || "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim().slice(0, 60)}» (opener_rule.page_boundary_stop).`);
				break;
			}

			if (next.type === "table") {           // content_data — usually a member
				// THE REST OF A TABLE THAT HELD A TABLE (the lesson table's rows after the row whose cell held the activity's own table:
				// its closing alert, «Finished!», «What have I learned?») is the lesson's, never the activity's data — the walk ends.
				// Data Input_Doc_Rules.nested_tables; env NESTEDTBL_OFF.
				if (next.block?.continuesTable === true && BilingualBuilder.nestedTablesOn()) break;
				// A PATHWAYS PERSONA TABLE is its own widget (KB 14A §14.2): the walk ends before it, so the main loop
				// captures it, rather than an un-built widget before it swallowing it as data (PWY1001 1.1's persona after
				// the «1C: Trust at work» typing activity). Read by the builder's own reader; data
				// interactive_builders.pathwaysPersona; env PERSONA_OFF.
				if (bundle.type !== "pathwaysPersona" && InteractiveBuilder.PathwaysPersonas(next.block)) break;
				// TITLE-SERIES trailing-table semantics: in a [title N]-delimited
				// accordion, a table arriving after the LAST panel already has content is the
				// section's own trailing media (CHFUN05's 觉得/想 video), which the gold ships
				// OUTSIDE the widget — the walk ends. A table BETWEEN titles (panel content,
				// the This/That in-panel videos) falls through to the normal capture below.
				// See #titleSeriesDecision; env ACCTITLEMEM_OFF.
				if (this.#titleSeriesDecision(bundle, items, j, next) === "break") break;
				// A FOLLOWING TABLE LED BY THE WRITER'S JOURNAL TAG IS THE NEXT ACTIVITY: «[Learning journal] 3D: Write a relevant
				// question / [Body] Go to your journal …» in a one-cell table after a flip-card table (the Pathways dialect) is its
				// own journal activity; a widget that already holds its table ends before it (member_rule.journal_table_ends;
				// env JOURNALTABLEEND_OFF).
				{
					const jte = DataService.Data.BoundaryBank?._meta?.member_rule?.journal_table_ends;
					if (jte && jte.enabled !== false && bundle.tables.length > 0
						&& !(typeof process !== "undefined" && process.env && process.env[jte.env || "JOURNALTABLEEND_OFF"])) {
						const first = String(next.block?.rows?.[0]?.[0] ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim();
						if (new RegExp(jte.cell_pattern, "i").test(first)) {
							run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: a following table opens with the writer's journal tag — the capture ends before it (journal_table_ends).`);
							break;
						}
					}
				}
				// A two-language table headed «Learning journal» ║ «Hautaka ako» after a widget that holds its table is the lesson's
				// journal note, set out after the box (dual_language.section_grouping.journal_note_after_box; env JOURNALNOTEOUT_OFF).
				if (bundle.tables.length > 0 && InteractiveScanner.#reoModeFor(run) && BilingualBuilder.journalNoteTable(next.block) >= 0) break;
				// A FOLLOWING ONE-ROW TABLE OF A PICTURE BESIDE THE WRITER'S ALERT IS THE PAGE'S OWN LAYOUT, not more of this widget's
				// data: «[Image] <address> ║ [alert] …» typed straight after a word-highlighter or other widget table was swallowed into
				// its hand-off box (OSAI101 lesson 2); the human builds the alert beside the picture on the page. A widget that already
				// holds a table ends its capture before it. Data member_rule.alert_table_ends; env ALERTTBLEND_OFF.
				{
					const ate = DataService.Data.BoundaryBank?._meta?.member_rule?.alert_table_ends;
					if (ate && ate.enabled !== false && bundle.tables.length > 0
						&& !(typeof process !== "undefined" && process.env && process.env[ate.env || "ALERTTBLEND_OFF"])
						&& next.block?.rows?.length === 1 && (next.block.rows[0] ?? []).length === 2) {
						const cellsA = next.block.rows[0].map((c) => String(c ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim());
						if (cellsA.some((c) => new RegExp(ate.alert_cell_pattern, "i").test(c)) && cellsA.some((c) => new RegExp(ate.picture_cell_pattern, "i").test(c))) {
							run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: a following one-row table pairs a picture with an alert — the capture ends before it (alert_table_ends).`);
							break;
						}
					}
				}
				// reoMode SECTION boundary: a `[H1] N.M` decimal section-opener table starts a NEW
				// section box (BilingualBuilder.bilingualSection), so a widget bundle must STOP here
				// and never swallow the next section's heading/prose into itself (which would produce
				// an over-extended activity box spanning more than one section). Gated by the
				// section_grouping flag + env REONEST_OFF.
				const _scfg = DataService.Data.EmitTemplates?.elements?.dual_language?.section_grouping;
				if (_scfg && _scfg.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env.REONEST_OFF)
					&& InteractiveScanner.#reoModeFor(run) && InteractiveScanner.#bilingualSectionOpener(next.block)) break;
				// A bilingual section also opens with a two-column table whose first row pairs a heading in each language
				// («[H2] Lesson 1 ║ [H2] Hei Mahi 1»): the writer's next section, not this widget's data. Fenced on a table already
				// captured. Data section_grouping.paired_heading_opener; env REOPAIRHEAD_OFF.
				{
					const pho = _scfg?.paired_heading_opener;
					if (pho && pho.enabled !== false && _scfg.enabled !== false && bundle.tables.length > 0
						&& !(typeof process !== "undefined" && process.env && (process.env.REONEST_OFF || process.env[pho.env ?? "REOPAIRHEAD_OFF"]))
						&& InteractiveScanner.#reoModeFor(run) && InteractiveScanner.#pairedHeadingTable(next.block, pho.cell_pattern)) {
						run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: a paired-heading table opens the next bilingual section — the capture ends before it.`);
						break;
					}
				}
				// A following TABLE whose cell carries a DIRECT DIFFERENT-type display-terminator
				// invocation is a NEW section, not this widget's data. For example, a table-authored
				// [speechbubble] could otherwise get trapped inside the current activity by the
				// "table is always a member" swallow rule below; terminate here instead, so the main
				// loop's #interactiveInTable opens it as its own separate free-body bundle. DIRECT
				// invocation only — this deliberately does NOT use the looser face-tag inference from
				// #interactiveInTable below, so ordinary face/data tables are left untouched.
				// Env ACTSPLIT_OFF. The table-cell form has its own data shape
				// (member_rule.display_terminator_table_cells): with pure_table_only it fires only
				// when the table IS the display widget authored as a table — every other cell a
				// picture or empty. A table that also carries data cells is the activity's OWN data
				// table (the quiz whose prompt cell is the bubble, the click drop whose first row
				// holds the bubble beside its image) and ending the capture there hands its rows to
				// the bubble. Env ACTSPLITTABLE_OFF restores the unrefined site. A run note names
				// every such table either way; the hosts the scoped flip-card / slideshow guards
				// below own are left to them.
				const mrT = DataService.Data.BoundaryBank._meta.member_rule;
				if (mrT.same_activity_display_terminates && normaliser
					&& !(typeof process !== "undefined" && process.env && process.env.ACTSPLIT_OFF)) {
					const ct = this.#tableDirectInvocation(next.block, normaliser);
					if (ct && ct !== bundle.type && (mrT.display_terminator_types ?? []).includes(ct)
						&& !(mrT.table_display_terminates_types ?? []).includes(bundle.type)
						&& !(mrT.table_display_terminates_types_slideshow ?? []).includes(bundle.type)) {
						const tcfg = mrT.display_terminator_table_cells;
						const tcOn = tcfg === undefined || tcfg === true || (tcfg && typeof tcfg === "object" && tcfg.enabled !== false);
						const unrefined = !!(typeof process !== "undefined" && process.env && process.env[(tcfg && tcfg.env) || "ACTSPLITTABLE_OFF"]);
						const pureOnly = !unrefined && !!(tcfg && typeof tcfg === "object" && tcfg.pure_table_only);
						const fires = tcOn && (!pureOnly || this.#displayTableIsPure(next.block, tcfg.image_cell_pattern, normaliser,
							mrT.display_terminator_types ?? [], tcfg.strip_red_notes !== false));
						run?.AddNote?.("info", "InteractiveScanner",
							`${bundle.activityId ? "Activity " + bundle.activityId : bundle.type}: a following table carries a [${ct}] cell — ${fires ? "it ends the " + bundle.type + " capture (a display widget authored as a table)" : "kept as the " + bundle.type + "'s own data table (display_terminator_table_cells.pure_table_only)"}.`);
						if (fires) break;
					}
				}
				// A MEMBER-based flipCard must TERMINATE at a FOLLOWING table that is itself a
				// DIFFERENT-type display widget (e.g. a [speech bubble] authored as a table, appearing
				// right after a set of flip cards) instead of absorbing it as more of its own data — an
				// absorbed table like that makes the member-card builder bail out to a plain
				// placeholder instead of building the cards. Uses the table's DIRECT invocation, so a
				// plain card-DATA table (an ordinary [back]/[front] face-data table, which is NOT a
				// display widget) is still absorbed as normal. Scoped to listed types. Data
				// member_rule.table_display_terminates_types; env FLIPTBL_OFF.
				if (normaliser && (mrT.table_display_terminates_types ?? []).includes(bundle.type)
					&& !(typeof process !== "undefined" && process.env && process.env.FLIPTBL_OFF)) {
					const ct2 = this.#tableDirectInvocation(next.block, normaliser);
					if (ct2 && ct2 !== bundle.type && (mrT.display_terminator_types ?? []).includes(ct2)) break;
				}
				// A member-based CAROUSEL/slideshow must LIKEWISE TERMINATE at a FOLLOWING table that
				// is itself a DIFFERENT-type DISPLAY widget (e.g. a [speech bubble] authored as a table,
				// appearing right after a run of slides) instead of ABSORBING it. Absorbing a
				// display-table like that makes the carousel builder bail to a placeholder AND denies
				// the speech bubble its own separate bundle (the carousel would run right past its last
				// slide into the next, unrelated widget). Same mechanism as the flipCard guard just
				// above, scoped to the slideshow types (which never use a data table themselves), so a
				// plain image/video carousel is unaffected and the main loop's #interactiveInTable opens
				// the table as its own free-body bundle. The writer tagged TWO separate widgets and the
				// finished page builds two — the writer's tag corresponds to the finished element. Data
				// member_rule.table_display_terminates_types_slideshow; env CARTBL_OFF.
				if (normaliser && (mrT.table_display_terminates_types_slideshow ?? []).includes(bundle.type)
					&& !(typeof process !== "undefined" && process.env && process.env.CARTBL_OFF)) {
					const ct3 = this.#tableDirectInvocation(next.block, normaliser);
					if (ct3 && ct3 !== bundle.type && (mrT.display_terminator_types ?? []).includes(ct3)) break;
				}
				// NUMBERED-SERIES CONTAINMENT (OSOH501-01 panel 4). Inside a
				// numbered-series host, a member TABLE that itself carries a DIFFERENT-type
				// interactive invocation (the [Click drop] values table typed inside the last
				// [Accordion 4] panel) becomes a NESTED sub-bundle — rendered in place inside the
				// panel (built when its builder succeeds, else an honest nested placeholder)
				// instead of arriving as a foreign data table that bails the host's rich build.
				// Same gating + data as the tag form above (member_rule.numbered_series_absorb);
				// requires a REAL series already captured (>= min_panels numbered tags). Env ACCNEST_OFF.
				const serCfg = mrT.numbered_series_absorb;
				if (normaliser && serCfg && serCfg.enabled !== false
					&& (serCfg.hosts ?? []).includes(bundle.type)
					&& !(typeof process !== "undefined" && process.env && process.env.ACCNEST_OFF)) {
					const ctN = this.#tableDirectInvocation(next.block, normaliser);
					if (ctN && ctN !== bundle.type) {
						const numReT = new RegExp(
							(serCfg.numbered_pattern ?? "\\[\\s*{type}\\s+\\d+").replace("{type}", bundle.type), "i");
						const nPanels = [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])]
							.filter((m) => m && m.type === "tag" && m.parse?.primary?.tag === bundle.type
								&& numReT.test(String(m.text ?? ""))).length;
						if (nPanels >= (serCfg.min_panels ?? 2)) {
							const sub = {
								type: ctN, canonTag: ctN, modifier: null,
								activityId: null, headingText: "",
								openerItems: [], memberItems: [], tables: [],
								instructions: [], media: [], redFlags: [],
								positionContext: bundle.positionContext,
								startIndex: j, endIndex: j + 1, nested: true,
							};
							this.#collectMember(sub, next, run);
							sub.tables.push(next.block);
							bundle.memberItems.push({ type: "nested", nestedBundle: sub });
							(bundle.nestedBundles ??= []).push(sub);
							run.AddNote("info", "InteractiveScanner",
								`${bundle.type}: nested [${ctN}] table absorbed as a sub-bundle; host continues.`);
							continue;
						}
					}
				}
				// A ONE-CELL TABLE OPENING WITH A CALLOUT TAG («[Alert] [H5] Grasses, ferns, and trees are all plants … [End alert]» typed
				// in its own table straight after a click drop's data table) is the writer's own box, laid out as a table: never the
				// widget's data. The walk ends before it, so the page path builds the box. Fenced on a data table already captured, so a
				// widget whose only table is a callout-led cell keeps it. Data member_rule.callout_table_terminates; env CALLOUTTBLEND_OFF.
				{
					const ctt = mrT.callout_table_terminates;
					// an activity whose data is typed as lines (a reorder's sentences, a quiz's options) ends before the box in the same way,
					// once it holds words of its own (callout_table_terminates.text_fence; env CALLOUTTXT_OFF)
					const tf = ctt?.text_fence;
					const hasWords = !!tf && tf.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[tf.env ?? "CALLOUTTXT_OFF"])
						&& !(tf.exclude_types ?? []).includes(bundle.type)
						&& bundle.memberItems.filter((m) => m && ((m.type === "black" && String(m.text ?? "").trim() !== "") || (m.type === "tag" && String(m.blackAfter ?? "").trim() !== ""))).length >= (tf.min_lines ?? 2);
					if (ctt && ctt.enabled !== false && normaliser && (bundle.tables.length > 0 || hasWords)
						&& !(typeof process !== "undefined" && process.env && process.env[ctt.env ?? "CALLOUTTBLEND_OFF"])
						&& !(ctt.exclude_reo !== false && InteractiveScanner.#reoModeFor(run))) {
						const box = this.#oneCellCalloutTable(next.block, normaliser, ctt);
						if (box) {
							run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: a one-cell table opens the writer's [${box}] box — the capture ends before it.`);
							break;
						}
					}
				}
				// A VIDEO AND ITS REMINDER TYPED AS A TABLE after an interactive's data table are lesson content: the walk ends before the table.
				// Data member_rule.video_alert_table_terminates; env VIDALERTTBL_OFF.
				{
					const vat = mrT.video_alert_table_terminates;
					if (vat && vat.enabled !== false && normaliser && bundle.tables.length > 0
						&& !(typeof process !== "undefined" && process.env && process.env[vat.env ?? "VIDALERTTBL_OFF"])
						&& this.#isVideoAlertTable(next.block, normaliser, vat)) {
						run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: a video-and-reminder table is the writer's own page content — the capture ends before it.`);
						next.block._videoAlertGrid = vat.grid ?? null;
						break;
					}
				}
				// A ONE-CELL TABLE OPENING WITH ITS OWN WIDGET TAG.The writer boxes a whole activity in a single cell, its tag first
				// («[Multichoice [autocheck]] 1B: Check your understanding / [Body] Choose the correct answer …»): that table is the next
				// widget, never a member of the capture before it. The walk ends before it and the main loop's #interactiveInTable opens
				// it. Fenced on captured content, so a bare opener keeps the table the writer put under it.
				// Data member_rule.widget_table_terminates; env WIDGETTBL_OFF.
				{
					const wtt = mrT.widget_table_terminates;
					if (wtt && wtt.enabled !== false && normaliser
						&& !(typeof process !== "undefined" && process.env && process.env[wtt.env ?? "WIDGETTBL_OFF"])
						&& (bundle.tables.length > 0 || bundle.memberItems.some((m) => m && ((m.type === "black" && String(m.text ?? "").trim() !== "")
							|| (m.type === "tag" && String(m.blackAfter ?? "").trim() !== ""))))) {
						const own = this.#oneCellWidgetTable(next.block, normaliser);
						if (own && own !== bundle.type) {
							run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: a one-cell table opens its own [${own}] — the capture ends before it.`);
							break;
						}
					}
				}
				// FOREIGN-TABLE SECTION BREAK (freeing the speech bubble from the page-layout
				// table). A free [speech bubble] whose member walk swallows a table that is NOT
				// bubble material — the writer's next SECTION laid out as a table ("[H3] Wireframes
				// | [embed video]", TEDC401-3.0; the slider/click-drop activity tables, TEDC402-2.0)
				// — would decline the whole widget and trap the section in the hand-off box with it.
				// The walk ENDS BEFORE such a table (left unconsumed, unlike the media-table
				// capture-then-break rules): a table carrying its own invocation self-captures as its
				// own widget via #interactiveInTable, and the rest takes the normal table path.
				// "Foreign" is the BUILDER'S OWN verdict — the public InteractiveBuilder.SbTableForeign
				// runs the rich composer's table reading under its most permissive assumption, so a
				// table it would decline even then belongs to a bundle that could never build anyway.
				// Fenced on captured content (a bubble invocation's own black text counts — the
				// content_on_invocation semantics), so an empty-bubble bundle keeps its exact shape.
				// Data member_rule.foreign_table_terminates; env SBFOREIGNTBL_OFF.
				{
					const ftT = mrT.foreign_table_terminates;
					if (ftT && ftT.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env.SBFOREIGNTBL_OFF)
						&& (ftT.types ?? ["speechBubble"]).includes(bundle.type)
						&& bundle.memberItems.some((m) => m && ((m.type === "black" && String(m.text ?? "").trim() !== "")
							|| (m.type === "tag" && String(m.blackAfter ?? "").trim() !== "")))
						&& typeof InteractiveBuilder !== "undefined"
						&& InteractiveBuilder.SbTableForeign(next.block)) {
						break;   // the table is NOT captured — it takes the normal page path
					}
				}
				// A BOX TYPED AS A TABLE OF ONE CELL AFTER THE BUBBLE'S WORDS IS THE PAGE'S OWN (foreign_table_terminates.callout_cell; env BUBBLEBOXTBL_OFF)
				{
					const cc = mrT.foreign_table_terminates?.callout_cell, on = cc && cc.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[cc.env]);
					const said = on && (mrT.foreign_table_terminates.types ?? ["speechBubble"]).includes(bundle.type) && bundle.memberItems.some((m) => m && ((m.type === "black" && String(m.text ?? "").trim()) || (m.type === "tag" && String(m.blackAfter ?? "").trim())));
					const cells = said ? (next.block?.rows ?? []).flat().map((c) => String((c && typeof c === "object" ? c.text : c) ?? "")).filter((c) => c.trim()) : [];
					if (cells.length === 1 && new RegExp(cc.pattern, "iu").test(cells[0])) {
						run?.AddNote?.("info", "InteractiveScanner", "speechBubble: the capture ends before the writer's box typed as a table of one cell (foreign_table_terminates.callout_cell).");
						break;
					}
				}
				bundle.tables.push(next.block);
				bundle.memberItems.push(next);
				// MEDIA-TABLE TERMINATION (the CHFUN "[slideshow]" dialect, as in CHFUN01).
				// In that family the writer authors a slideshow as ONE table whose every cell is a
				// media cell ([image]/[video] tag + URL, optional [caption]) — the table IS the
				// whole widget, so the member walk ENDS right after capturing it. Without this,
				// the carousel would run on past the table and swallow the next section (the
				// "[dropquiz] 1A Check your understanding" quiz) into its own hand-off box. The
				// media-cell table form belongs to the CHFUN family alone.
				// Data member_rule.media_table_terminates; env CARMEDTBL_OFF.
				{
					const mtT = DataService.Data.BoundaryBank._meta.member_rule.media_table_terminates;
					if (mtT && mtT.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env.CARMEDTBL_OFF)
						&& (mtT.types ?? ["carousel"]).includes(bundle.type)
						&& this.#isMediaTable(next.block, mtT)) {
						j++;   // the table itself stays captured; the walk ends AFTER it
						break;
					}
				}
				// MEDIA|CAPTION-TABLE TERMINATION (as in OSSC401-1.0). The sibling of the
				// rule above for the dialect where each row pairs a media cell with the
				// slide's PROSE. That table IS the whole slideshow, so the walk ends at
				// it; without this OSSC401's carousel would swallow the next section's
				// heading, body and video into its hand-off box (the gold ends the
				// carousel at the table). Video-scoped, so the image|caption families
				// keep their own capture unchanged.
				// Data member_rule.media_caption_table_terminates; env CARCAPTBL_OFF.
				{
					const mcT = DataService.Data.BoundaryBank._meta.member_rule.media_caption_table_terminates;
					if (mcT && mcT.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env.CARCAPTBL_OFF)
						&& (mcT.types ?? ["carousel"]).includes(bundle.type)
						&& this.#isMediaCaptionTable(next.block, mcT)) {
						j++;   // the table itself stays captured; the walk ends AFTER it
						break;
					}
				}
				// TABLE SECTION BREAK BEFORE THE NEXT CAROUSEL (the third member of the
				// media-table family, and the only one that is shape-BLIND). A writer who
				// lays out several slideshows in a row types one invocation + one table
				// each; absorbed into ONE bundle, the lot would bail the builder outright
				// (extraTypes), leaving XTAS101-0.0 a single hand-off box where the GOLD
				// ships THREE separate carousels — one per table, exactly as written. Once
				// a table is captured and ANOTHER invocation of this same widget lies ahead,
				// the table IS this widget and the walk ends at it; the prose between the two
				// renders as ordinary body, again matching the gold. Deliberately NOT a
				// blanket "any table ends a carousel": a bundle whose SECOND table has no
				// invocation of its own keeps both (the builder makes slides from both),
				// because releasing an untagged table to the body path could leak its raw
				// [image]/[video] tags. Data member_rule.carousel_table_terminates_before_next;
				// env CARSPLIT_OFF.
				{
					const ctT = DataService.Data.BoundaryBank._meta.member_rule.carousel_table_terminates_before_next;
					if (ctT && ctT.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env.CARSPLIT_OFF)
						&& (ctT.types ?? ["carousel"]).includes(bundle.type)
						// REO / BILINGUAL modules excluded: their tables belong to the bilingual
						// machinery, and releasing what follows one into the body would put literal
						// tags on TRR301's pages.
						&& !(ctT.exclude_reo !== false && InteractiveScanner.#reoModeFor(run))
						&& this.#panelDelimiterAhead(items, j + 1, bundle, ctT)) {
						j++;   // the table itself stays captured; the walk ends AFTER it
						break;
					}
				}
				continue;
			}
			if (next.type === "black") {           // free_text_content
				// A standalone "Phase N" line (a fundamentals PHASE BOUNDARY used by one family of
				// modules) is a HARD terminator: it is never a widget member, so a quiz or other widget
				// at the end of a phase must not swallow the next phase's delimiter and content along
				// with it (that family's own "[end quiz]" closer resolves to "end mcq", which is not an
				// absolute terminator on its own). Data-driven text terminators; env FUNDPHASE_OFF
				// turns this off (the line is then swallowed as a plain member).
				const _absTxt = DataService.Data.BoundaryBank._meta.member_rule.terminators_absolute_text ?? [];
				if (_absTxt.length && !(typeof process !== "undefined" && process.env && process.env.FUNDPHASE_OFF)) {
					const _bt = String(next.text || "").trim();
					if (_bt && _absTxt.some((re) => new RegExp(re, "i").test(_bt))) break;
					if (_bt && ContentConverter.PhaseColonLine(_bt, run)) break;   // «Phase 4:» starts the phase too
				}
				// after a data widget's table, a sentence that asks for a box to type in («… [insert text box]») is the activity's next
				// task, not the widget's: the walk ends, the box stays open (embeds.open_box; env TYPEOPENBOX_OFF)
				if (bundle.tables.length > 0 && (DataService.Data.EmitTemplates.embeds?.open_box?.release_from ?? []).includes(bundle.type) && ContentConverter.OpenBoxAfter(items, j)) {
					if (bundle.activityOwner) bundle._postTableResume = true;
					break;
				}
				bundle.memberItems.push(next);
				this.#harvestMedia(bundle, next);
				continue;
			}

			const p = next.parse.primary;
			// a set of tabs opened by markers riding on headings («[Tab 4] [H4] …») ends at a HIGHER heading after its last marker
			// («[H3] Your social media behaviour is important right now!» — the next section) (data bare_series_opener.riding_marker)
			if (bundle._bareRideLevel && j > (bundle._bareLastIdx ?? Infinity) && p && /^h[1-6]$/.test(String(p.tag))
				&& parseInt(String(p.tag).slice(1), 10) < bundle._bareRideLevel) break;
			// A standalone RED "Phase N" span (no primary tag, class noise/instruction, ENTIRE
			// folded text matching the phase_text delimiter_pattern) is a fundamentals PHASE
			// BOUNDARY: a HARD terminator, never a member — the red-text twin of the BLACK-line
			// terminators_absolute_text check above (without it, a phase-boundary span would be
			// swallowed into a widget bundle and that phase would never open as its own
			// content). Gated to fundamentals body_class + single-file + the data flag. Data
			// fundamentals_panels.phase_text.red_delimiter; env FUNPANRED_OFF.
			if (!p && this.#redPhaseDelimiter(next, run)) break;
			// The Writers Template's OWN prompt line («Insert brief introductory text.», «In this section outline any
			// connections …» — red_flag.omit_placeholders.phrases, with or without the typed lead cue) is a HARD terminator: the
			// template puts that line where a page section's text begins, so what follows it is the section's content, never a
			// widget's data — a carousel request typed above the introduction prompt would otherwise swallow the whole
			// introduction and its video. The prompt line itself still renders through the body path, where the placeholder
			// rule omits it. Data member_rule.template_prompt_terminates; env PROMPTFENCE_OFF.
			if (!p && this.#templatePromptLine(next)) break;
			if (this.#nextNumberedItem(bundle, next)) {
				// the writer's one [body text] before the next item is the page's own text again («Watch this video …», ART1006)
				const bodies = []; for (let k = startJ + 1; k < j; k++) if (items[k]?.type === "tag" && items[k].parse?.primary?.tag === "body") bodies.push(k);
				if (bodies.length === 1) { const back = new Set(items.slice(bodies[0], j)); bundle.memberItems = (bundle.memberItems ?? []).filter((m) => !back.has(m)); j = bodies[0]; }
				break;
			}
			// A TILE-PAGE marker (`[Tile N content]` / `[Tile N]`, the WJFUN family's phase
			// boundary) is a HARD terminator too: it resolves to the `shape n` SUBTAG, so without
			// this a widget open at the end of a tile would swallow the next tile's marker (and its
			// `[H1]` / LI / SC block) as members, the panel would never open and the marker would
			// leak as a Writers Note. Same gate as the phase delimiter above (fundamentals body
			// class + single-file) plus the tile_pages registry row. Data
			// fundamentals_panels.tile_pages.scanner_hard_terminator; env TILEPAGE_OFF.
			if (this.#tilePageMarker(next, run)) break;
			// An INQUIRY PANEL OPENER (`[Tab N]` / `[New tab]` / `[New side tab]`, the `tab n`
			// SUBTAG) is a HARD terminator of every NON-`tabs` bundle on a registry-known Inquiry
			// module's single-file page: an un-closed carousel / flip-card capture would otherwise
			// run THROUGH the next opener and take the whole panel with it (CEDR401 `[Tab 5]`, TWHA902
			// `[Tab 4]` / `[Tab 6]` / `[Tab 9]`). Data inquiry_tabs.opener_stops_capture; env INQOPENER2_OFF.
			if (this.#inquiryOpenerMarker(next, bundle, run)) break;
			// A suppressed numbered/bare accordion invocation is a fundamentals PHASE BOUNDARY on
			// a gated page (accordion-as-phases): a HARD terminator, never a member — no bundle may
			// swallow a phase delimiter (the same principle as the other phase-delimiter checks
			// above; scanner_hard_terminator). The "dissolve" link form is NOT a boundary and keeps
			// the default member handling. Data fundamentals_panels.phase_text
			// .accordion_delimiter; env FUNPANACC_OFF.
			if (p?.directive === "INTERACTIVE"
				&& (DataService.Data.EmitTemplates?.body_region?.fundamentals_panels?.phase_text
					?.accordion_delimiter?.scanner_hard_terminator !== false)) {
				const _accForm = this.#accordionPhaseForm(next, run);
				if (_accForm === "break" || _accForm === "noop") break;
			}
			// INSTRUCTION-DOMINANT span: a writer instruction that happens to name-drop tag-words
			// (e.g. "...reset button at the end of this activity") can get misread as a phantom tag.
			// Inside an open bundle it must NOT terminate the walk (which would orphan the widget's
			// following data table, leaving it stranded outside the widget) nor render as a phantom
			// button — swallow it as an instruction MEMBER instead. Scoped to this member walk only;
			// classification elsewhere in the pipeline is unchanged.
			// Data member_rule.instruction_dominant_member; env INSTRDOM_OFF.
			const _mrID = DataService.Data.BoundaryBank._meta.member_rule;
			if (normaliser && (_mrID.instruction_dominant_member ?? false)
				&& !(typeof process !== "undefined" && process.env && process.env.INSTRDOM_OFF)
				&& normaliser.IsInstructionDominant(next.parse, _mrID.instruction_dominant_min_words ?? 8)) {
				// BRIDGE-TO-DATA ONLY: swallow the instruction (the answer-key / randomise note)
				// solely when it sits right before the widget's DATA TABLE (a uses_data_table widget) —
				// so the rule bridges the widget to its table (ENGS302 1A) but can NEVER extend a bundle
				// across an instruction into FREE PROSE the human keeps (no over-capture).
				const _entryID = DataService.Data.BoundaryBank.interactives[bundle.type];
				const _nextTable = items[j + 1] && items[j + 1].type === "table" && items[j + 1].consumedBy === undefined;
				if (_entryID?.uses_data_table && _nextTable) {
					this.#collectMember(bundle, next, run);
					continue;
				}
			}

			// THE UPLOAD BUTTON AFTER ANY WIDGET'S DATA IS THE ACTIVITY'S BUTTON: «<table> / [Button] Go to dropbox / [end activity]». The walk
			// ends at it, so it shows on the page (member_rule.upload_button_tail; env UPBTNTAIL_OFF)
			{
				const ub = DataService.Data.BoundaryBank._meta.member_rule.upload_button_tail;
				const jt = ub?.journal, jOn = jt && jt.enabled !== false && jt.types.includes(bundle.type) && p?.tag === "button" && !(typeof process !== "undefined" && process.env && process.env[jt.env ?? "WIDGETJOURNAL_OFF"])
					&& new RegExp(jt.label_pattern, "i").test((String(next.text ?? "").replace(/^\s*\[[^\]]*\]/, "") + " " + String(next.blackAfter ?? "")).replace(/[*_]+/g, "").trim())
					&& !items.slice(j + 1, j + 5).some((x) => x?.type === "tag" && x.parse?.primary?.tag === "button" && /drop\s*box/i.test(String(x.text ?? "") + String(x.blackAfter ?? "")));   // the work goes on to its upload button
				if (ub && ub.enabled !== false && p?.tag === "button" && (jOn || (ub.clean_hows ?? []).includes(p?.how)) && !(ub.except_types ?? []).includes(bundle.type)
					&& !(typeof process !== "undefined" && process.env && process.env[ub.env ?? "UPBTNTAIL_OFF"])
					&& (jOn || new RegExp(ub.label_pattern, "i").test(String(next.blackAfter ?? "").replace(/[*_]+/g, "").trim()))
					&& bundle.memberItems.some((m) => m && (m.type === "table" || String(m.type === "black" ? m.text : m.blackAfter ?? "").trim()))
					&& (bundle.canonTag === "activity" || !this.#panelDelimiterAhead(items, j + 1, bundle, DataService.Data.BoundaryBank._meta.member_rule.button_tail_terminates ?? {}))) {
					// no table of the widget's still to come before the activity ends
					let more = false;
					for (let k = j + 1; k < items.length; k++) {
						const x = items[k], d = x?.parse?.primary?.directive;
						if (x?.type === "table") { more = true; break; }
						if (x?.type === "tag" && (["CONTAINER_OPEN", "CONTAINER_CLOSE", "PAGE_BOUNDARY", "SECTION_MARKER", "INTERACTIVE"].includes(d) || /^h[1-6]$|^heading$|^body$/.test(x.parse?.primary?.tag ?? ""))) break;
					}
					if (!more) {
						run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: the capture ends before the activity's upload button «${String(next.blackAfter).trim().slice(0, 40)}» (upload_button_tail).`);
						break;
					}
				}
			}

			// TRAILING-BUTTON SECTION BREAK. A [button] after the accordion's last panel —
			// usually the bundle's very LAST member — is the writer's post-accordion button
			// ("[Go to journal]") that the member walk swallowed, not panel content: the GOLD
			// almost never puts a button inside a panel, and a swallowed button carries the
			// accordion on into the next section entirely (XGF9003-1.0 would swallow [Body], the
			// journal button, "[H2] Time management", an image and an [Alert] after its eight
			// clean panels). So the walk ENDS at it and the button renders through the normal
			// body path — a REAL button, exactly where the writer put it, which no in-panel
			// rendering could better. This is the same section-break family as the media-series
			// and media-table rules, and no accordion that builds carries a [button] member, so
			// it cannot change an existing build. FENCED so it can never truncate a real
			// multi-panel accordion: it fires only once the bundle has captured content AND no
			// further panel delimiter lies ahead.
			// Data member_rule.button_tail_terminates; env ACCBTNTAIL_OFF.
			{
				const btT = DataService.Data.BoundaryBank._meta.member_rule.button_tail_terminates;
				// A GO-TO-JOURNAL button at the tail stays the widget's member (the go-journal machinery
				// ships its heading after the widget) — and it is the widget's LAST member: the walk takes
				// it and ends, so the writer's next element (a speech bubble, the lesson summary) is never
				// swallowed after it. Data button_tail_terminates.go_journal_closes; env GOJOURNALTAIL_OFF.
				const _gjBtn = this.#isGoJournalButton(next);
				const _gjc = btT?.go_journal_closes;
				const _gjCloses = _gjBtn && !!_gjc && _gjc.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env[_gjc.env ?? "GOJOURNALTAIL_OFF"]);
				if (btT && btT.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env.ACCBTNTAIL_OFF)
					// The rule also covers the CAROUSEL, and each type turns off on its OWN
					// env toggle so the two can be tested independently. `env_by_type` is
					// DATA — covering a further type is a data edit plus one map entry, never
					// a code change.
					&& !(typeof process !== "undefined" && process.env
						&& (btT.env_by_type ?? {})[bundle.type]
						&& process.env[(btT.env_by_type ?? {})[bundle.type]])
					&& ((btT.types ?? ["accordion"]).includes(bundle.type)
						// a type that ends its walk at the go-to-journal button alone (go_journal_closes.also_types;
						// env SCGJTAIL_OFF): its own control buttons stay members
						|| (_gjBtn && _gjCloses && !!_gjc.also_types && (_gjc.also_types.types ?? []).includes(bundle.type)
							&& !(typeof process !== "undefined" && process.env && process.env[_gjc.also_types.env ?? "SCGJTAIL_OFF"])))
					&& (btT.tags ?? ["button"]).includes(p?.tag)
					&& p?.directive !== "INTERACTIVE"
					// A PHANTOM button — the writer's "[embed audio with a link and play
					// button]" (HIS1006-11.0) resolves to primary tag `button` because of the
					// word BURIED in it, and breaking there would truncate the accordion's own
					// sources. The `clean_hows` distinction is exactly this test: a
					// genuine tag resolves exact/denumbered, a tag-word inside prose resolves
					// how:"embedded".
					&& (btT.clean_hows ?? ["exact", "denumbered", "denumbered_head", "exception"]).includes(p?.how)
					&& (!_gjBtn || _gjCloses)
					&& bundle.memberItems.some((m) => m && (m.type !== "tag" || m.parse?.primary?.directive !== "INTERACTIVE"
						// For a speech bubble the content very often rides ON the
						// invocation ("[speech bubble] Remember: Good design is responsible
						// design." and nothing else), so an invocation carrying black text
						// counts as captured content. DATA-listed per type.
						|| ((btT.content_on_invocation_types ?? []).includes(bundle.type)
							&& String(m.blackAfter ?? "").trim() !== "")))
					// A type listed in panel_subtags_by_type (flipCard) releases its tail
					// button ONLY when the deck is EXPLICITLY face-delimited — at least one
					// captured [front]/[back]/[Card N] member. A marker-less prose bundle
					// made reachable by the release would build a GARBLE (consecutive
					// paragraphs paired as faces, a section heading inside a card front, the
					// writer's example lines lost — as CEDK401-6.0 would), so a marker-less
					// deck keeps its honest hand-off box; the face-marked decks (ENGI405,
					// PHE1007) release and build their humans' own cards. No entry for a type
					// = no extra requirement, so accordion/carousel/speechBubble are unaffected.
					&& ((((btT.panel_subtags_by_type ?? {})[bundle.type]) == null)
						|| bundle.memberItems.some((m) => m && m.type === "tag"
							&& (((btT.panel_subtags_by_type ?? {})[bundle.type]) ?? []).includes(m.parse?.primary?.tag)))
					// The lookahead fence protects a MULTI-PANEL widget whose panels are
					// SUB-tags (accordion, carousel). A speech bubble's "panels" are separate
					// INVOCATIONS, so a following [speech bubble] is a DIFFERENT SPEAKER —
					// applied to bubbles, the fence would block nearly every candidate (TEDC401
					// is full of bubble markers). DATA-listed per type.
					&& ((btT.delimiter_ahead_skip_types ?? []).includes(bundle.type)
						|| !this.#panelDelimiterAhead(items, j + 1, bundle, btT))) {
					// Mark the bundle so the BUILDER can scope its leak guard to builds this
					// break made possible. A widget that only becomes buildable because a
					// trailing button was released must not put a literal writer tag on the
					// page (as BLL262-1.0's black "[Audio]" line would), and the builder's
					// other leak guard is scoped to `mvUsed` and cannot see this route.
					bundle._buttonTail = true;
					if (_gjBtn && !this.#textBubblesEnd(bundle, p, DataService.Data.BoundaryBank._meta.member_rule)) { this.#collectMember(bundle, next, run); j++; }
					break;
				}
			}

			// FACE-WIDGET body resumption: a flipCard/speechBubble — whose signature carries
			// front/back and NEVER 'body' — that has ALREADY captured a face treats a following
			// [Body] ELEMENT as the writer RESUMING free body. The finished page keeps that [Body]
			// OUTSIDE the widget (e.g. two flip cards, then separate [Body] text below them). A
			// [Body]-based flip form with NO faces (a module whose card backs are themselves [Body]
			// tags) never trips this, so its [Body] members are preserved as part of the widget.
			// Data: member_rule.body_terminates_after_face.
			const _mrB = DataService.Data.BoundaryBank._meta.member_rule;
			// FACE / REVEAL member terminator (the general form of the rule above). A [Body] ELEMENT
			// after the widget has already captured a FACE/REVEAL member — [front]/[back]/[drop]/
			// [answer] — is the writer RESUMING free body (the finished page keeps it OUTSIDE the
			// widget). Keyed off the CAPTURED member, not the widget's signature, so it also covers a
			// clickDrop's FRONT/DROP reveal form (whose signature does not formally list front/back).
			// A [Body]-BASED form with NO face/reveal member ever captures one → never trips → its
			// [body] members stay content. Data: member_rule.face_member_tags.
			// A [Body] that carries its OWN face tag («[back] [body] <the card's back text>») is that face's content, not free
			// body resuming: the flip card's back typed with the paragraph tag. Data member_rule.face_body_combined;
			// env FACEBACKBODY_OFF.
			const _fbc = _mrB.face_body_combined;
			const ownFace = !!_fbc && _fbc.enabled !== false && (_fbc.types ?? ["flipCard"]).includes(bundle.type)
				&& !(typeof process !== "undefined" && process.env && process.env[_fbc.env ?? "FACEBACKBODY_OFF"])
				&& new RegExp(_fbc.marker_pattern ?? "^\\[\\s*back\\s*\\]\\s*\\[\\s*body\\s*\\]$", "i")
					.test(String(next.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/\s+/g, " ").trim());
			if (_mrB.body_terminates_after_face && p?.tag === "body" && p?.directive !== "INTERACTIVE" && !ownFace) {
				const faceTags = _mrB.face_member_tags ?? ["front", "back", "drop", "answer"];
				// For a DATA-TABLE widget, count a face tag only on a genuine captured face MEMBER
				// (a [front]/[back]/[drop]/[answer], which is a SUBTAG), NOT on the widget's OWN
				// invocation, whose MODIFIER words can coincidentally look like a face word (e.g.
				// "[reorder – show answer]" resolves to tags [reorder, answer]). Counting the
				// invocation itself would falsely fire this terminator on the very FIRST following
				// [body], so a data-table widget (reorder/dragAndDrop/…) would capture NOTHING and
				// its data table would leak outside the activity entirely. Genuine face members are
				// SUBTAG; the invocation itself is INTERACTIVE — that's the distinction this checks.
				// SCOPED to uses_data_table widgets: for those, a following table is unambiguously the
				// widget's data (post-table body-termination is handled below by
				// body_terminates_after_table), so suppressing the false face-terminator here cannot
				// over-capture free body; FACE/REVEAL widgets (flipCard/clickDrop/speechBubble) keep
				// their exact original behaviour unchanged. Data member_rule.face_excludes_invocation;
				// env FACEINVOKE_OFF reverts.
				const _entryF = DataService.Data.BoundaryBank.interactives[bundle.type];
				const excludeInvocation = (_mrB.face_excludes_invocation ?? true)
					&& !(typeof process !== "undefined" && process.env && process.env.FACEINVOKE_OFF)
					&& _entryF?.uses_data_table === true;
				// a modal's tile picture («[image – front of tile] <address>») reads a face word but is no face: in a modal
				// bundle a media member is never counted (modal_gathering.tile_media_not_face; env MODTILEFACE_OFF)
				const _mgF = _mrB.modal_gathering;
				const tileNotFace = !!_mgF && _mgF.tile_media_not_face === true && (_mgF.types ?? ["modal"]).includes(bundle.type)
					&& !(typeof process !== "undefined" && process.env && process.env[_mgF.tile_media_not_face_env ?? "MODTILEFACE_OFF"]);
				// find the MOST-RECENT captured face member
				let recentFace = null;
				for (let k = bundle.memberItems.length - 1; k >= 0; k--) {
					const m = bundle.memberItems[k];
					if (tileNotFace && m.type === "tag" && ["image", "video", "audio"].includes(m.parse?.primary?.tag)) continue;
					if (m.type === "tag" && !(excludeInvocation && m.parse?.primary?.directive === "INTERACTIVE")
						&& m.parse?.tags?.some((t) => faceTags.includes(t.tag))) { recentFace = m; break; }
				}
				// An EMPTY face — a [back]/[front] with NO inline content of its own — takes its
				// content from the FOLLOWING [body] ELEMENT(s) instead (a card form like [Front] [H5]
				// title [image] [back] [body], where the title+image ride the front and the back text
				// is a separate following [body]). That [body] IS the face's content, not a free-body
				// section break, so keep capturing while the most-recent face is still empty (its
				// content is still arriving). A face that already carries inline content, followed by
				// a SEPARATE free [body], still terminates as described above. Data
				// member_rule.face_empty_keeps_body; env FACEBODY_OFF.
				const faceKeepsBody = recentFace
					&& !String(recentFace.blackAfter ?? "").replace(/\u{1f534}\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}/gu, "").trim()
					&& (_mrB.face_empty_keeps_body ?? true)
					&& !(typeof process !== "undefined" && process.env && process.env.FACEBODY_OFF);
				if (recentFace && !faceKeepsBody && !this.#slideAhead(items, j, bundle, _mrB.numbered_slides_absorb)) break;   // [Body] resumes free body after a CONTENT-carrying face member
			}

			// «[Dropdown text]» and its words end at the next [Body], or at the picture that leads into the next box (member_rule.drop_text_ends; env FOLDTEXT_OFF)
			const dte = _mrB.drop_text_ends;
			if (dte?.enabled && (dte.types ?? []).includes(bundle.type) && (p?.tag === "body" || p?.tag === "image") && !dte.aliases.includes(p.alias)
				&& !(typeof process !== "undefined" && process.env && process.env[dte.env])) {
				const at = bundle.memberItems.findLastIndex((m) => m.type === "tag" && dte.aliases.includes(m.parse?.primary?.alias));
				const said = at >= 0 && (String(bundle.memberItems[at].blackAfter ?? "").trim() || bundle.memberItems.slice(at + 1).some((m) => m.type === "table" || String(m.text ?? "").trim()));
				if (said && p.tag === "body") break;
				if (said) {
					let k = j + 1;
					while (k < items.length && k < j + dte.look_ahead && (items[k].type === "black" ? !/^\s*(?:[•●]|\d{1,2}[.)])/.test(String(items[k].text ?? "")) : items[k].type === "tag" && [items[k].parse?.primary?.tag, items[k].parse?.primary?.alias].some((t) => dte.picture_tags.includes(t)))) k++;
					if (items[k]?.type === "tag" && dte.opener_tags.includes(items[k].parse?.primary?.tag)) break;
				}
			}

			// a title-only widget whose content is a red note ends at the next [body] (member_rule.noted_content_title_ends_at_body; env NOTEDTITLEBODY_OFF)
			if (p?.tag === "body" && p?.directive !== "INTERACTIVE") {
				const nct = _mrB.noted_content_title_ends_at_body;
				if (nct && nct.enabled !== false && (nct.types ?? []).includes(bundle.type)
					&& !(typeof process !== "undefined" && process.env && process.env[nct.env ?? "NOTEDTITLEBODY_OFF"])) {
					const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
					const opener = bundle.memberItems.find((m) => m.type === "tag" && m.parse?.primary?.directive === "INTERACTIVE");
					const rest = bundle.memberItems.slice(bundle.memberItems.indexOf(opener) + 1);
					const line = String(opener?.blackAfter ?? "");
					const black = line.replace(RED, " ").trim();
					// the note rides on the opener line after its words, or on the unnamed red member that follows it
					const reds = [...line.matchAll(RED)].map((m) => m[1].trim()).filter(Boolean)
						.concat(rest.filter((m) => m.type === "tag" && !m.parse?.primary).map((m) => String(m.text ?? "").replace(RED, "$1").replace(/[\u{1f534}]/gu, "").replace(/\[\/?RED TEXT\]/g, "").trim()).filter(Boolean));
					const noteRe = new RegExp(nct.note_pattern, "i");
					if (opener && black && reds.length && reds.every((x) => noteRe.test(x)) && !/^\s*\u{1f534}/u.test(line)
						&& rest.every((m) => (m.type === "black" && !String(m.text ?? "").trim()) || (m.type === "tag" && !m.parse?.primary))) break;
				}
			}

			// SELF-CAPTIONED widget (speechBubble): the bubble TEXT rides on the widget's OWN
			// invocation ([speech bubble] <text>), not in a [front]/[back] face or a data table — so a
			// [Body] ELEMENT after it is the writer RESUMING FREE BODY. The human renders the bubble
			// small and the [body] + everything after as normal page content (XGF9001-00, where one
			// [speech bubble] would otherwise swallow "This module will help you…" + bullets + a video + a 2nd
			// bubble). Terminate once the invocation already carries its text. Same section-break family
			// as body_terminates_after_face/_after_table; a per-type list (NOT a blanket rule) keeps it
			// from ever firing for table/face-authored widgets (e.g. flipCard) whose invocation text may
			// legitimately precede a [body] (a [body] is never the bubble's OWN text).
			// Data: member_rule.body_terminates_after_invocation_text_types.
			if (p?.tag === "body" && p?.directive !== "INTERACTIVE"
				&& (_mrB.body_terminates_after_invocation_text_types ?? []).includes(bundle.type)) {
				const sawInvocationText = bundle.memberItems.some((m) => m.type === "tag"
					&& m.parse?.primary?.directive === "INTERACTIVE"
					&& String(m.blackAfter ?? "")
						.replace(/\u{1f534}\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}/gu, "").trim().length > 0);
				// CONVERSATION form: the bubble text rides on captured [black] members (the
				// Prompt/AI-response lines), NOT the invocation — whose "Conversation layout" modifier
				// sits INSIDE the tag, so blackAfter is empty. Without this check, a conversation-style
				// speech bubble could swallow a following [body] paragraph that should render on its
				// own, and even merge in a second, unrelated conversation. Once the bubble has captured
				// black content, a following [Body] is a section break. A [body] is never a
				// speechBubble's OWN content.
				const sawBlackContent = bundle.memberItems.some((m) =>
					m.type === "black" && String(m.text ?? "").trim().length > 0);
				if (sawInvocationText || sawBlackContent) break;   // bubble text already captured → [body] resumes free body
			}

			// SHAPE-PATTERN SECTION BREAK. A shapeHover widget authors repeating [shape n] > [body] >
			// [image] groups; a [body] that begins AFTER the current shape group is already COMPLETE
			// (an [image]/media member seen since the most recent [shape n], with NO new [shape n]
			// opening a fresh group) is the writer RESUMING free body — the finished page keeps it
			// OUTSIDE the widget as ordinary following prose. Every legitimate shape-description
			// [body] is immediately preceded by its own [shape n] (with no image captured in the
			// group yet), so it never trips this check. Same family as
			// body_terminates_after_face/_table/_invocation_text above; the LONE SECTION-BREAK
			// HEADING rule further below handles the section heading that typically follows.
			// Data member_rule.body_section_break_after_shape (+ _types); env SHAPEBODY_OFF.
			if (p?.tag === "body" && p?.directive !== "INTERACTIVE"
				&& (_mrB.body_section_break_after_shape ?? false)
				&& (_mrB.body_section_break_after_shape_types ?? ["shapeHover"]).includes(bundle.type)
				&& !(typeof process !== "undefined" && process.env && process.env.SHAPEBODY_OFF)) {
				let sawImageSinceShape = false, reachedShape = false;
				for (let k = bundle.memberItems.length - 1; k >= 0; k--) {
					const m = bundle.memberItems[k];
					if (m.type === "tag" && m.parse?.tags?.some((t) => /^shape\b/.test(t.tag))) { reachedShape = true; break; }
					if (m.type === "tag" && ["image", "video", "audio"].includes(m.parse?.primary?.tag)) sawImageSinceShape = true;
				}
				if (reachedShape && sawImageSinceShape) break;   // shape group complete → this [body] resumes free body
			}

			// SLIDE-PATTERN SECTION BREAK. A carousel slide is typically shaped [slide n] > [H#] >
			// [body] (main text, before the image) > [image] > [body] (an example caption, after the
			// image) — ONE caption after the image. A FURTHER [body] (an [image] seen since the last
			// [slide n] AND a [body] ALREADY captured after that image — i.e. a SECOND post-image
			// body) is the writer RESUMING free body after the last slide; the finished page renders
			// it as an ordinary <p> after the whole carousel. Same family as
			// body_section_break_after_shape above, but a slideshow specifically allows one
			// post-image caption per slide before treating anything further as a section break.
			// Data member_rule.body_section_break_after_slide (+ _types); env CARSLIDE_OFF.
			if (p?.tag === "body" && p?.directive !== "INTERACTIVE"
				&& (_mrB.body_section_break_after_slide ?? false)
				&& (_mrB.body_section_break_after_slide_types ?? ["carousel", "rotateBanner"]).includes(bundle.type)
				&& !(typeof process !== "undefined" && process.env && process.env.CARSLIDE_OFF)) {
				let sawBodySince = false, postImageBody = false, reachedSlide = false;
				for (let k = bundle.memberItems.length - 1; k >= 0; k--) {
					const m = bundle.memberItems[k];
					if (m.type === "tag" && m.parse?.tags?.some((t) => /^slide\b/.test(t.tag))) { reachedSlide = true; break; }
					const mp = m.type === "tag" ? m.parse?.primary : null;
					const isBody = mp?.tag === "body" || (m.type === "black" && String(m.text ?? "").trim().length > 0);
					if (isBody) sawBodySince = true;
					if (["image", "video", "audio"].includes(mp?.tag) && sawBodySince) postImageBody = true;
				}
				if (reachedSlide && postImageBody && !this.#titledSlideBody(bundle, next)) break;   // 2nd post-image body → free body resumes after the carousel
			}

			// A [BODY] AFTER NUMBERED PANELS THAT LEADS INTO ANOTHER WIDGET (BLL246 lesson 2: «[Accordion 1] Example 1» …
			// «[accordion 3] Example 3», each panel black lines only, then «[body] Find the compound sentences …» and «[word select]»):
			// the [body] is the next activity's instruction, not a panel's — the accordion ends before it. Only where no panel so far
			// holds a [body] of its own (a panel written with [body] lines keeps them) and the next line opens a widget.
			// Data member_rule.accordion_body_before_widget; env ACCBODYWIDGET_OFF.
			{
				const abw = _mrB.accordion_body_before_widget;
				if (p?.tag === "body" && p?.directive !== "INTERACTIVE" && abw && abw.enabled !== false
					&& (abw.types ?? ["accordion"]).includes(bundle.type)
					&& !(typeof process !== "undefined" && process.env && process.env[abw.env ?? "ACCBODYWIDGET_OFF"])) {
					const mk = new Set(abw.marker_tags ?? ["accordion"]);
					let markers = 0, bodies = 0;
					for (const m of bundle.memberItems) {
						if (m?.type !== "tag") continue;
						if ((m.parse?.tags ?? []).some((x) => mk.has(x.tag))) markers++;
						else if (m.parse?.primary?.tag === "body") bodies++;
					}
					let q = j + 1;
					while (q < items.length && items[q]?.type === "black" && !String(items[q].text ?? "").trim()) q++;
					const nx = items[q];
					if (markers >= (abw.min_markers ?? 2) && !bodies && nx?.type === "tag" && nx.parse?.primary?.directive === "INTERACTIVE"
						&& !(nx.parse?.tags ?? []).some((x) => mk.has(x.tag))) break;
				}
			}

			// MEDIA-SERIES SECTION BREAK (as in ENGS404-00). A carousel authored as a
			// back-to-back RUN of [image]/[video] members directly after the invocation —
			// "[insert image carousel] [image 1] [image 2] [image 3] [image 4]" — IS the series:
			// the writer's own list delimits the widget, and the first following non-media ELEMENT
			// tag (a [body], a heading, a [button], a data marker…) is the SECTION resuming.
			// Without this the walk would keep absorbing to the page end, dumping the whole
			// introduction/vocabulary section into the placeholder so the build always declines.
			// Scoped hard: fires only when the bundle has NO [slide N] marker AND every substantive
			// captured member so far is the invocation, a media member, a video's own link/title
			// black line, or a writer instruction — i.e. the capture is still a PURE media run
			// (>= media_series_min_run). Interleaved dialects (image>body>image slide captions)
			// never satisfy the pure-run test and keep the ordinary capture BY CONSTRUCTION; the
			// terminator set is "any tag ELEMENT whose primary is not image/video/audio/caption"
			// (a heading after the run is a trailing section, not a slide — as in EXPFUN02 and
			// ENGJ403, whose trailing sections would otherwise become bogus slides). Data
			// member_rule.media_series_break (+ _types/_min_run); env CARSERIES_OFF.
			// the caption of the last picture or video, typed just before the writer's closing tag, is still the slideshow's
			// (member_rule.media_series_last_caption; env CARAUDIOWORDS_OFF)
			const _lc = _mrB.media_series_last_caption;
			const _lastCaption = !!_lc && _lc.enabled !== false && !!p && p.alias === "caption"
				&& !(typeof process !== "undefined" && process.env && process.env[_lc.env ?? "CARAUDIOWORDS_OFF"])
				&& (() => {
					let q = j + 1; while (items[q]?.type === "black" && !String(items[q].text ?? "").trim()) q++;
					return items[q]?.type === "tag" && new RegExp(_lc.end_pattern, "i").test(String(items[q].parse?.folded ?? ""));
				})();
			if (p && !_lastCaption && p.directive !== "INTERACTIVE"
				&& !["image", "video", "audio", "caption"].includes(p.tag)
				&& (_mrB.media_series_break ?? false)
				&& (_mrB.media_series_break_types ?? ["carousel", "rotateBanner"]).includes(bundle.type)
				&& !(typeof process !== "undefined" && process.env && process.env.CARSERIES_OFF)) {
				let mediaRun = 0, pure = true, sawSlideMarker = false, lastWasVideo = false;
				for (const m of bundle.memberItems) {
					if (!m) continue;
					if (m.type === "table" || m.type === "nested") { pure = false; break; }
					if (m.type === "black") {
						if (!String(m.text ?? "").trim()) continue;
						// a link/title line directly after a video is that video's reference line
						if (lastWasVideo && (m.block?.links?.length || /https?:\/\//.test(String(m.text ?? "")))) { lastWasVideo = false; continue; }
						pure = false; break;
					}
					const mp = m.parse?.primary;
					if (!mp) {
						if (["instruction", "noise"].includes(m.parse?.class)) continue;   // writer notes ride along
						pure = false; break;
					}
					if (mp.directive === "INTERACTIVE") { lastWasVideo = false; continue; }   // the invocation itself
					if (mp.tag === "slide n" || mp.tag === "slide"
						|| (m.parse?.tags ?? []).some((t) => t.tag === "slide n")) { sawSlideMarker = true; break; }
					if (["image", "video", "audio"].includes(mp.tag)) { mediaRun++; lastWasVideo = mp.tag === "video"; continue; }
					pure = false; break;
				}
				if (pure && !sawSlideMarker && mediaRun >= (_mrB.media_series_min_run ?? 2)) {
					break;   // the media run IS the carousel → this element resumes the section
				}
			}

			// SAME-TYPE GROUP SPLIT. A SECTION heading BETWEEN two same-type widget GROUPS must split
			// them (e.g. an [H4] section heading sitting between one set of flip cards and a second,
			// unrelated set of flip cards — the finished page ships TWO separate flip-card containers
			// with that heading rendered free between them, not fused into one big container).
			// Discriminator: a heading whose IMMEDIATELY-FOLLOWING member is a SAME-type INTERACTIVE
			// opener (a new [flip card]) is a between-group section heading — a card-FRONT heading, by
			// contrast, is followed by its own [image], never by another [flip card]. Terminate so the
			// heading renders as free content and the next group opens its own separate bundle. Scoped
			// to listed widget types (the multi-instance widgets whose heading_is_terminator flag is
			// false). Data member_rule.heading_splits_same_type_groups; env FLIPGROUP_OFF.
			if (p && ["h2", "h3", "h4", "h5"].includes(p.tag) && normaliser
				&& (_mrB.heading_splits_same_type_groups ?? []).includes(bundle.type)
				&& !(typeof process !== "undefined" && process.env && process.env.FLIPGROUP_OFF)) {
				const nx = items[j + 1];
				if (nx && nx.type === "tag" && nx.parse?.primary?.directive === "INTERACTIVE") {
					const nxType = this.#widgetTypeFor(nx.parse.primary.tag, nx.parse.primary.alias, normaliser);
					if (nxType === bundle.type) break;   // section heading before a new same-type group → split here
				}
			}

			// TITLE-SERIES [body] SEMANTICS (the CHFUN05 [title N] dialect).
			// Once a bundle holds a captured NUMBERED title member, a [body] is decided by
			// the SERIES, not by the table-data section break below: (a) a [body] directly
			// after a title is that panel's opening content — captured; (b) a [body]
			// arriving while ANOTHER numbered title lies ahead is still in-panel content
			// (the gold nests each panel's "[body] Watch the video…" + video table INSIDE
			// accContent — CHFUN05's This/That panels); (c) a [body] arriving after the
			// LAST panel already has content is the writer's section RESUMING — the walk
			// ends, and the trailing "[body] Watch the video and count along." + its video
			// table ship OUTSIDE the widget, exactly where CHFUN05's gold puts them. Only a
			// bundle carrying a numbered title member (the CHFUN05 dialect) reaches this. Data
			// member_rule.title_panel_member (body_break/lookahead); env ACCTITLEMEM_OFF (title
			// members are only ever captured under the same toggle, so this block is dormant with it).
			if (p?.tag === "body") {
				const tsd = this.#titleSeriesDecision(bundle, items, j);
				if (tsd === "capture") { this.#collectMember(bundle, next, run); continue; }
				if (tsd === "break") break;           // series over — the section resumes
			}

			// THE CLOSING SECTION AFTER THE DROPBOX BUTTON (a family dialect: the Blended Literacy modules).
			// The writer ends the module's last activity with `[Button] Upload to dropbox [trigger engagement]` and then
			// closes the module with a celebration `[image]` + `[body] Congratulations on completing this module…`. The
			// activity box already closes at that button, but the last widget's capture would run on and swallow the
			// closing picture and text (as in BLL210's 12-modal + carousel bundle for Activity 8G, or BLL230's
			// clickDrop); the gold keeps them FREE. So in the listed family, a [body] / [image] after a captured
			// upload-to-dropbox button member ends the walk. Data
			// member_rule.dropbox_button_ends_capture {module_pattern, button_label_pattern, stop_tags}; env DROPBOXEND_OFF.
			const _dbe = _mrB.dropbox_button_ends_capture;
			if (_dbe && _dbe.enabled !== false && p && p.directive !== "INTERACTIVE"
				&& (_dbe.stop_tags ?? ["body", "image"]).includes(p.tag)
				&& !(typeof process !== "undefined" && process.env && process.env[_dbe.env ?? "DROPBOXEND_OFF"])
				&& new RegExp(_dbe.module_pattern, "i").test(String(run?.moduleCode ?? ""))) {
				const _lab = new RegExp(_dbe.button_label_pattern, "i");
				if ((bundle.memberItems ?? []).some((mm) => mm?.type === "tag" && mm.parse?.primary?.tag === "button"
					&& _lab.test(`${mm.text ?? ""} ${mm.blackAfter ?? ""}`))) break;
			}

			// A BUTTON AFTER A TEXT BUBBLE IS NEVER BUBBLE CONTENT. A speech bubble holds words (and a picture); a «[button]» or
			// «[MTK quiz]» typed after its words is the page's own element: absorbed, it made the whole run of bubbles decline to a
			// placeholder. The capture ends before it. Data member_rule.speech_bubble_ends_before; env SBBUTTONEND_OFF.
			{
				const sbe = _mrB.speech_bubble_ends_before;
				if (sbe && sbe.enabled !== false && bundle.type === "speechBubble" && (sbe.tags ?? []).includes(p?.tag)
					&& !(typeof process !== "undefined" && process.env && process.env[sbe.env ?? "SBBUTTONEND_OFF"])
					&& bundle.tables.length === 0
					// the bubble holds real words of its own: a bubble that names a document or audio file keeps the whole capture
					&& !bundle.memberItems.some((m) => /\.(?:docx?|mp3|m4a|wav|pdf)(?![a-z])/i.test(`${m?.text ?? ""} ${m?.blackAfter ?? ""}`))
					&& bundle.memberItems.some((m) => m && (m.type === "black" || m.parse?.primary?.tag === "speech bubble")
						&& String((m.type === "black" ? m.text : m.blackAfter) ?? "").replace(/__[^_]*__|\[LINK:[^\]]*\]|https?:\/\/\S+/g, " ")
							.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length >= (sbe.min_words ?? 3))) {
					run?.AddNote?.("info", "InteractiveScanner", `speechBubble: the capture ends before the writer's [${p.tag}] (speech_bubble_ends_before).`);
					bundle.keepTrailingMedia = true;
					break;
				}
			}

			// … and a run of bubbles that are words alone, each on its own tag's line («[Thought bubble] Which influences support
			// wellbeing?»), ends before a «[Button]» (member_rule.text_bubbles_end_before; env BUBNEXTTAG_OFF).
			{
				if (this.#textBubblesEnd(bundle, p, _mrB)) {
					run?.AddNote?.("info", "InteractiveScanner", `speechBubble: bubbles of words alone — the capture ends before the writer's [${p.tag}] (text_bubbles_end_before).`);
					bundle.keepTrailingMedia = true;
					break;
				}
			}

			// A QUIZ'S CLOSING PARAGRAPH IS PAGE TEXT. A «[body]» paragraph typed after a quiz's marked answers, with nothing
			// quiz-like after it before the next heading, activity, interactive or page end («Did you find that tricky? …»),
			// is the page's own text: the capture ends before it. Data member_rule.quiz_closing_body_ends; env QUIZTAILBODY_OFF.
			{
				const qb = _mrB.quiz_closing_body_ends;
				if (qb && qb.enabled !== false && (qb.types ?? []).includes(bundle.type) && p?.tag === "body"
					&& !(typeof process !== "undefined" && process.env && process.env[qb.env ?? "QUIZTAILBODY_OFF"])
					&& String(next.blackAfter ?? "").split(/\s+/).filter((w) => /\p{L}/u.test(w)).length >= (qb.min_words ?? 12)
					&& new RegExp(qb.answered_pattern, "i").test(this.#capturedText(bundle))
					&& !new RegExp(qb.answer_line_pattern, "im").test(String(next.blackAfter ?? ""))
					&& this.#onlyProseToSectionEnd(items, j + 1, qb)) {
					run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: the quiz's closing paragraph — the capture ends before it (quiz_closing_body_ends).`);
					bundle.keepTrailingMedia = true;
					break;
				}
			}

			// THE CLOSING UPLOAD BUTTON IS THE ACTIVITY'S, NEVER THE WIDGET'S. «[Button] Upload to dropbox [trigger engagement]»
			// typed as the last thing of its section (only writer's notes between it and the page's end, the next [Activity] or a
			// heading) is the activity's upload button: a widget that already holds content ends before it, so the page path
			// builds the button. An upload button with more of the widget typed after it stays where it was.
			// Data member_rule.closing_dropbox_button_ends_capture; env DBXCLOSEBTN_OFF.
			{
				const cdb = _mrB.closing_dropbox_button_ends_capture;
				if (cdb && cdb.enabled !== false && p?.tag === "button"
					&& !(typeof process !== "undefined" && process.env && process.env[cdb.env ?? "DBXCLOSEBTN_OFF"])
					&& (bundle.tables.length > 0 || bundle.memberItems.length >= (cdb.min_members ?? 2))
					&& new RegExp(cdb.button_label_pattern, "i").test(`${next.text ?? ""} ${next.blackAfter ?? ""}`)
					&& this.#onlyNotesToSectionEnd(items, j + 1, cdb.before_closer && cdb.before_closer.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env[cdb.before_closer.env ?? "DBXENDCLOSER_OFF"])
						? { ...cdb, section_end_tags: [...(cdb.section_end_tags ?? []), ...(cdb.before_closer.closer_tags ?? [])] } : cdb)) {
					run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: the section's closing upload button — the capture ends before it (closing_dropbox_button_ends_capture).`);
					bundle.keepTrailingMedia = true;   // media typed before the button stays the widget's own (a slideshow's videos)
					break;
				}
			}

			// A BOX THE WRITER OPENS AFTER A QUIZ IS THE PAGE'S: a quiz that holds lines of its own ends before a box opener.
			// Data member_rule.quiz_box_opener_ends; env ALERTWITHIMG_OFF.
			{
				const qbo = _mrB.quiz_box_opener_ends;
				if (qbo && qbo.enabled !== false && (qbo.types ?? []).includes(bundle.type) && p?.directive === "CONTAINER_OPEN"
					&& (qbo.tags ?? ["alert", "important"]).includes(p.tag)
					&& !(typeof process !== "undefined" && process.env && process.env[qbo.env ?? "ALERTWITHIMG_OFF"])
					&& (bundle.memberItems ?? []).length >= (qbo.min_members ?? 2)) {
					run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: the writer's [${p.tag}] box after the quiz — the capture ends before it (quiz_box_opener_ends).`);
					bundle.keepTrailingMedia = true;
					break;
				}
			}

			// A BUTTON AFTER A TICK LIST IS THE PAGE'S, NEVER THE LIST'S: a checklist that holds its own lines ends before the
			// next button («[Button: Submit Learning]»), so the list can be built and the button too.
			// Data member_rule.selection_list_button_ends {env SELBOXFORMS_OFF}.
			{
				const slb = _mrB.selection_list_button_ends;
				if (slb && slb.enabled !== false && bundle.type === "selectionBox" && (slb.tags ?? ["button"]).includes(p?.tag)
					&& !(typeof process !== "undefined" && process.env && process.env[slb.env ?? "SELBOXFORMS_OFF"])
					&& bundle.memberItems.some((m) => m && m.type === "black" && new RegExp(slb.list_line_pattern, "m").test(String(m.text ?? "")))) break;
			}

			// A CLICK-TO-REVEAL TYPED IN LINES ENDS AT THE NEXT [Body]: «**Who** – …», «**What** – …» under one tag are its buttons
			// and panels, and what the writer tags after them is the page's (member_rule.typed_lines_end; env CDLINESET_OFF)
			{
				const tle = _mrB.typed_lines_end;
				if (tle && tle.enabled !== false && (tle.types ?? []).includes(bundle.type) && (tle.tags ?? ["body"]).includes(p?.tag)
					&& !(typeof process !== "undefined" && process.env && process.env[tle.env ?? "CDLINESET_OFF"])) {
					const mem = bundle.memberItems ?? [], re = new RegExp(tle.line_pattern, "u");
					if (mem.filter((m) => m?.type === "tag" && m.parse?.primary?.directive === "INTERACTIVE").length === 1 && !String(mem[0]?.blackAfter ?? "").trim()
						&& !mem.some((m) => m?.type === "table") && mem.slice(-(tle.min_lines ?? 3)).filter((m) => m?.type === "black" && re.test(String(m.text ?? "").trim())).length >= (tle.min_lines ?? 3)) break;
				}
			}

			// THE ONE-STATEMENT WIDGET ENDS AT THE NEXT HEADING.A slider typed as its opener's own statement («[slider] I know
			// about Te Wheke») plus a red scale note holds no table and no member of its own, so neither the table-data
			// section break below nor the lone-heading rule (which waits for a captured member, and keeps a heading followed by a
			// picture) can end it — and the whole next section («[H3] What is Te Wheke?», its picture request, its paragraphs)
			// went into the un-built widget's box. For a listed type, a heading reached while the bundle holds no table and
			// nothing but notes ends the capture. Data member_rule.heading_ends_bare_opener {types}; env BAREOPENHEAD_OFF.
			{
				const _hbo = _mrB.heading_ends_bare_opener;
				if (_hbo && _hbo.enabled !== false && p && ["h1", "h2", "h3", "h4", "h5"].includes(p.tag)
					&& (_hbo.types ?? []).includes(bundle.type) && bundle.tables.length === 0
					&& !(typeof process !== "undefined" && process.env && process.env[_hbo.env ?? "BAREOPENHEAD_OFF"])
					&& (bundle.memberItems ?? []).every((m) => m === items[bundle.startIndex]   // the opener's own statement
						|| (m.type === "black" && !String(m.text ?? "").trim())
						|| (m.type === "tag" && (m.parse?.primary?.directive === "INSTRUCTION" || m.parse?.class === "instruction" || !m.parse?.primary?.tag)))) break;
			}

			// TABLE-DATA SECTION-BREAK resumption (OSBY201-02 + OSAI501-01): a [Body] ELEMENT or an
			// [H2]-[H5] section HEADING that appears AFTER a TABLE-DATA widget (uses_data_table —
			// typing/dragAndDrop/dropQuiz/memoryGame…) has captured its table is the writer starting
			// a NEW SECTION. The table is the widget's content; the [body]/heading and ANYTHING after
			// it (e.g. a following speechBubble + video)
			// belong OUTSIDE the widget. This OVERRIDES heading_is_terminator:false (that flag only
			// protects the widget's OWN internal headings, which sit in/before the data — a heading
			// AFTER the data table is not internal). Slideshow widgets (carousel/rotateBanner) are
			// EXEMPT (their trailing [body] is a slide caption the image-carousel builder handles).
			// Data: member_rule.{body,heading}_terminates_after_table (+ _exempt_types/_levels).
			if (p?.directive !== "INTERACTIVE" && bundle.tables.length > 0) {
				const entry = DataService.Data.BoundaryBank.interactives[bundle.type];
				let exempt = (_mrB.body_terminates_after_table_exempt_types ?? []).includes(bundle.type);
				// THE [BODY] AFTER A CAROUSEL'S SLIDE TABLE. The exemption above keeps an image-series
				// carousel's trailing [body] as its slide caption, but this check only runs once the bundle HOLDS a table —
				// and a carousel whose slides ARE a table carries its captions in the cells: the [body] after that table is
				// the next section (the gold keeps it outside the carousel, free or in the next activity box). For a listed
				// type the exemption is lifted.
				// Data member_rule.body_after_slide_table_ends; env CARBODYEND_OFF.
				const _cbe = _mrB.body_after_slide_table_ends;
				let _cbeLifted = false;
				if (exempt && _cbe && _cbe.enabled !== false && (_cbe.types ?? []).includes(bundle.type)
					&& !(typeof process !== "undefined" && process.env && process.env[_cbe.env ?? "CARBODYEND_OFF"])) { exempt = false; _cbeLifted = true; }
				// The HEADING rule has its own exemption list. The slideshow types would otherwise be exempt from
				// BOTH rules through the shared body list ("their trailing [body] is a slide caption"), but a
				// SECTION HEADING after a carousel's slide table is never a slide: a table-slides carousel would
				// swallow the writer's next section — heading, paragraphs, lists, images, the rest of the page
				// (AGH1005 2.0 "Parts of a plant", AGH1009 5.0's four h3 sections) — and the builder would drop
				// every word of it (the gold keeps the text as free body). Absent key → the shared list.
				// Data member_rule.heading_terminates_after_table_exempt_types; env CARHEADEND_OFF.
				const hList = _mrB.heading_terminates_after_table_exempt_types;
				const hExempt = (Array.isArray(hList) && !(typeof process !== "undefined" && process.env && process.env.CARHEADEND_OFF))
					? hList.includes(bundle.type) : exempt;
				const headingLevels = _mrB.heading_terminates_after_table_levels ?? ["h2", "h3", "h4", "h5"];
				const isBreak = (_mrB.body_terminates_after_table && p?.tag === "body" && !exempt)
					|| (_mrB.heading_terminates_after_table && headingLevels.includes(p?.tag) && !hExempt);
				// THE BREAK IS SCOPED TO THE CURRENT PANEL for a type whose writer delimits NUMBERED panels
				// (the accordion): a table in an EARLIER panel is that panel's content, so a [Body] / heading right after
				// the writer's next `[accordion N] Title` is the new panel's own content, not a new section (as in
				// MXFL301-4.0's "The box method", whose last panel would otherwise be empty). Only when the last numbered
				// delimiter was captured AFTER the last table. Data member_rule.panel_scoped_table_break;
				// env ACCPANELBREAK_OFF.
				let tableInPanel = true;
				const _psb = _mrB.panel_scoped_table_break;
				const _psbPat = (isBreak && _psb && _psb.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env[_psb.env ?? "ACCPANELBREAK_OFF"]))
					? _psb.types?.[bundle.type]
						// a click-to-reveal's own numbered panels (more_types; env CDPANELTABLE_OFF)
						?? (p?.tag !== "body" || typeof process !== "undefined" && process.env && process.env[_psb.more_types?.env ?? "CDPANELTABLE_OFF"] ? null : _psb.more_types?.[bundle.type]) : null;
				if (_psbPat) {
					// only the item RIGHT AFTER the writer's new numbered delimiter (the panel's opening [Body] / heading):
					// once the panel has opened, the ordinary break applies again, so a panel the writer left empty
					// (OSOH201-1.0's `[Accordion 3] Taha whānau` over the next section) cannot run on past its first item
					const _re = new RegExp(_psbPat, "i");
					const _mem = bundle.memberItems ?? [];
					const _last = _mem[_mem.length - 1];
					if (_last?.type === "tag" && _re.test(String(_last.text ?? "")
						.replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim())) tableInPanel = false;
				}
				// A carousel that OWNS its activity box keeps the box open for the prose after its slide table:
				// the gold keeps that prose inside the box (the same hold the converter's owner close site applies
				// through _postTableResume); a carousel that owns no box leaves it free.
				if (_cbeLifted && entry?.uses_data_table && isBreak && tableInPanel && bundle.activityOwner
					&& p?.tag === "body" && _cbe.owned_box_stays_open !== false) bundle._postTableResume = true;
				if (entry?.uses_data_table && isBreak && tableInPanel && !this.#numberedPanelAhead(items, j, bundle, _mrB)) break;   // section break resumes after the data table
				// THE UNCLASSIFIED ACTIVITY RESUMES FREE BODY AT THE [Body] AFTER ITS TABLE. The
				// unclassified activity (an `[Activity N]` with a data table and no widget keyword — the BLL
				// phonics form) has no boundary-bank entry, so the rule above never reaches it and its walk
				// would swallow the writer's post-table `[Body]` ("When you have finished writing all of the
				// words, read your list back to your supervisor") and the `[Button] Upload to dropbox` after
				// it into the hand-off dump. The gold mostly keeps that prose FREE inside the same box, after
				// the built widget (BLL210 1E: h3 + p + flipCards + p + buttonD). The walk ends here and the
				// bundle is flagged so the converter's owner close site keeps the box OPEN for the resumed
				// prose; autoClose / the upload button then close it.
				// Data: opener_rule.unclassified_activity_lead.post_table_resume   Env: UNCLASSTAIL_OFF
				if (isBreak && bundle.type === "unclassified" && bundle.activityOwner) {
					const _ptr = DataService.Data.BoundaryBank?._meta?.opener_rule?.unclassified_activity_lead?.post_table_resume;
					if (_ptr && _ptr.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env[_ptr.env || "UNCLASSTAIL_OFF"])
						&& (p?.tag === "body" || _ptr.headings_too === true)) {
						// only the writer's LAST prose resumes free body: a [Body] between two data
						// tables (BLL175 1B's words table → "Now write…" → the sentences table) is the
						// widget's own instruction and the second table its data — ending the walk there
						// would put that table on the page as a kept <table>. Look ahead to the walk's
						// natural end; another table there keeps the walk going.
						let _more = false;
						for (let q = j + 1; q < items.length; q++) {
							const nx = items[q];
							if (nx.consumedBy !== undefined) break;
							if (nx.type === "table") { _more = true; break; }
							if (nx.type !== "tag") continue;
							const np = nx.parse?.primary;
							if (!np) continue;
							// a widget invocation ahead (a [flip card] / [hint slider] the writer typed after
							// the instruction) is the activity's own next widget, not resumed free body —
							// cutting there would split it out of the dump and lose it (ENGS201 4C, XLP03 2A)
							// — except the writer's upload marker («[Button] Upload to Dropbox [Dropbox to trigger
							// engagement]», a drop-down by its alias): that is the activity's upload button, so the prose
							// before it resumes as page text (post_table_resume.upload_ahead_ends; env UNCLASSDBX_OFF)
							const _uae = _ptr.upload_ahead_ends;
							if (np.directive === "INTERACTIVE" && _uae && _uae.enabled !== false
								&& !(typeof process !== "undefined" && process.env && process.env[_uae.env ?? "UNCLASSDBX_OFF"])
								&& new RegExp(_uae.pattern ?? "drop\\s*-?\\s*box", "i").test(`${np.fragment ?? ""} ${np.alias ?? ""}`)
								&& !new RegExp(_uae.not_pattern ?? "drop\\s*-?\\s*down", "i").test(String(np.fragment ?? ""))) break;
							if (np.directive === "INTERACTIVE" && _ptr.widget_ahead_keeps !== false) { _more = true; break; }
							if (np.directive === "PAGE_BOUNDARY" || np.directive === "SECTION_MARKER"
								|| np.directive === "INTERACTIVE" || np.directive === "CONTAINER_CLOSE") break;
							if (np.tag === "activity" || absolute.has(np.tag) || /^h[1-5]$/i.test(np.tag ?? "")) break;
						}
						if (!_more) {
							bundle._postTableResume = true;
							break;
						}
					}
				}
			}

			// LONE SECTION-BREAK HEADING.
			// A heading_is_terminator:false widget legitimately holds internal headings, but across
			// the corpus those fall into only three shapes: (a) the LEAD title (a heading BEFORE any
			// captured content), (b) a CLUSTER of two or more sibling panel/front headings, or (c) a
			// card FRONT immediately followed by its [image]. A SINGLE heading that lands AFTER the
			// widget has captured at least one genuine content member, has NO sibling [H2]-[H5]
			// before the bundle's next ABSOLUTE terminator, AND is FOLLOWED BY ordinary section
			// content (a [body]/[video]/[audio]/table/list — NOT an [image] front, NOT widget
			// sub-content) is the writer STARTING A NEW SECTION that the widget must not own — the
			// finished page renders that heading and what follows it OUTSIDE the widget. DISTINCT
			// from heading_terminates_after_table above (that needs a captured TABLE; this fires when
			// the captured content is floating black members / images with no table yet — e.g. a
			// shapeHover's text-box labels). The LEAD + CLUSTER + follow=image exclusions keep every
			// legitimate internal heading intact. Data:
			// member_rule.lone_heading_section_break (+ lone_heading_follow_section_tags); env LONEHEAD_OFF.
			// Slideshow types (carousel/rotateBanner) carry a slide TITLE per slide; the LAST
			// slide's heading is "lone" (no sibling heading after it) and would otherwise falsely
			// trip this rule, truncating the carousel before its final slide. A blanket exemption
			// would instead let the SECTION heading AFTER the whole carousel (OSOH501-01 "[H3] How
			// to use hauora…" following the 4th slide) be swallowed as a bogus 5th slide, killing
			// the build (the empty trailing slide bails the builder). So the exemption is PRECISE —
			// a heading whose nearest preceding substantive member is a [Slide N]/[slide] MARKER is
			// that slide's title (always internal, as in OSAI501-04); any OTHER heading in a
			// slideshow runs the standard lone+follow test below, whose follow=image exclusion keeps
			// a heading-opened slide's title inside (its [image] follows) while a trailing section
			// heading (followed by [body] text) correctly terminates the carousel.
			// Data slideshow_heading_internal (+ slideshow_heading_lone_break); env CARTRAIL_OFF.
			let slideshowExempt = (_mrB.slideshow_heading_internal ?? []).includes(bundle.type);
			if (slideshowExempt && (_mrB.slideshow_heading_lone_break ?? false)
				// REO/bilingual modules keep the blanket exemption: their text-form carousels
				// flow through the bilingual placeholder pipeline, and splitting one at a lone
				// heading re-exposes raw members the merged dump was containing (a literal-tag
				// leak on TRR301).
				&& !InteractiveScanner.#reoModeFor(run)
				// Only an IMAGE-carrying carousel (the buildable image-slide form) runs the
				// precise test: its interior slide titles are protected by the follow=image
				// exclusion, so only a genuine trailing section heading breaks. A TEXT-form
				// carousel (heading+body slides, NO [image] member yet — MXDB302's quiz
				// carousels) keeps the blanket exemption: every one of its slide headings is
				// followed by body text, so the lone test would cut its LAST slide off
				// (as in MXDB302-06).
				&& bundle.memberItems.some((m) => m && m.type === "tag" && m.parse?.primary?.tag === "image")
				&& !(typeof process !== "undefined" && process.env && process.env.CARTRAIL_OFF)) {
				let precededByMarker = false;
				for (let k = bundle.memberItems.length - 1; k >= 0; k--) {
					const m = bundle.memberItems[k];
					if (m.type === "black" && !String(m.text ?? "").trim()) continue;
					if (m.type === "tag") {
						const mp = m.parse?.primary;
						if (mp?.directive === "INSTRUCTION" || m.parse?.class === "instruction") continue;
						precededByMarker = mp?.tag === "slide n" || mp?.tag === "slide"
							|| (m.parse?.tags ?? []).some((t) => t.tag === "slide n");
					}
					break;   // first substantive member decides
				}
				slideshowExempt = precededByMarker;
			}
			if (headingTerminates === false && p && ["h2", "h3", "h4", "h5"].includes(p.tag)
				&& (_mrB.lone_heading_section_break ?? false)
				&& !slideshowExempt
				&& !(typeof process !== "undefined" && process.env && process.env.LONEHEAD_OFF)) {
				const faceTags = _mrB.face_member_tags ?? ["front", "back", "drop", "answer"];
				const widgetSubTags = new Set([...faceTags, "shape n", "tab n", "slide n"]);
				const isGenuineContent = (m) => {
					if (m.type === "black") return String(m.text ?? "").trim().length > 0;
					if (m.type === "table") return true;
					if (m.type === "tag") {
						const mp = m.parse?.primary;
						if (!mp || mp.directive === "INSTRUCTION") return false;
						if (["image", "video", "audio", "button"].includes(mp.tag)) return true;
						if (m.parse?.tags?.some((t) => widgetSubTags.has(t.tag))) return true;
					}
					return false;
				};
				// (1) the widget already captured >=1 genuine content member (NOT the LEAD-title case)
				const contentCaptured = bundle.memberItems.some(isGenuineContent);
				if (contentCaptured) {
					// PANEL-LABEL exclusion. A NUMBERED multi-panel widget authors each panel as
					// [clickdrop N image] > [clickdrop N text] > [H#] label > [body] > [image]*3. EVERY
					// panel heading is followed by its own [body], and the LAST panel's heading is
					// "lone" (no sibling [H#] after it), so the plain LONE SECTION-BREAK HEADING check
					// above would falsely terminate the widget right at the last panel — fragmenting a
					// single clickDrop widget into an activity box + a stray numberless box + a leaked
					// plain-body paragraph. A heading whose NEAREST preceding captured member (skipping
					// the widget's own empty [clickdrop N text] opener and any retained notes, with NO
					// free body/media/table in between) is a SAME-TYPE interactive panel opener is that
					// panel's LABEL, never a section break — the same idea as exclusion (c) above ("a
					// card FRONT immediately followed by its [image]"). A shapeHover's genuine section
					// heading, by contrast, is preceded by shape CONTENT (image/body), not a same-type
					// opener, so it still correctly terminates. Data
					// lone_heading_panel_label_exclude; env LONECLUSTER_OFF.
					// SINGLE-TYPE guard: only a clean same-type panel cluster (all absorbed extraTypes
					// === bundle.type — e.g. clickDrop+clickDrop+…) qualifies. A MULTI-TYPE mega-merge
					// (several different widget types absorbed together) is NOT a panel cluster — its
					// internal [H#] headings are genuine widget boundaries, so keep the ordinary
					// termination behaviour there (otherwise an already-over-merged bundle would only
					// grow further).
					const singleTypeCluster = !(bundle.extraTypes ?? []).some((t) => t !== bundle.type);
					let isPanelLabel = false;
					if ((_mrB.lone_heading_panel_label_exclude ?? true) && normaliser && singleTypeCluster
						&& !(typeof process !== "undefined" && process.env && process.env.LONECLUSTER_OFF)) {
						for (let k = bundle.memberItems.length - 1; k >= 0; k--) {
							const m = bundle.memberItems[k];
							if (m.type === "black") { if (String(m.text ?? "").trim()) break; continue; }
							if (m.type === "table") break;
							if (m.type === "tag") {
								const mp = m.parse?.primary;
								if (mp?.directive === "INSTRUCTION") continue;   // skip a retained note
								if (mp?.directive === "INTERACTIVE") {
									isPanelLabel = this.#widgetTypeFor(mp.tag, mp.alias, normaliser) === bundle.type;
									// an opener carrying its own address is a complete widget, not a panel's empty opener
									// (member_rule.panel_label_opener_with_link; env PANELLABELLINK_OFF)
									const plw = _mrB.panel_label_opener_with_link;
									if (isPanelLabel && plw && plw.enabled !== false
										&& !(typeof process !== "undefined" && process.env && process.env[plw.env ?? "PANELLABELLINK_OFF"])
										&& new RegExp(plw.url_pattern ?? "https?://", "i").test(String(m.blackAfter ?? ""))) isPanelLabel = false;
								}
								break;   // first substantive tag decides
							}
						}
					}
					const stopsBundle = (it2) => {
						if (it2.type !== "tag") return false;
						const pp = it2.parse?.primary;
						if (!pp) return false;
						if (pp.tag === "activity" || it2.parse.tags?.some((t) => t.tag === "activity")) return true;
						if (pp.tag === "h1" || absolute.has(pp.tag)) return true;
						return pp.directive === "INTERACTIVE" || pp.directive === "CONTAINER_CLOSE" || pp.directive === "PAGE_BOUNDARY";
					};
					// (2) LONE: no sibling [H2]-[H5] between here and the bundle's next absolute terminator
					let lone = true;
					for (let k = j + 1; k < items.length; k++) {
						const it2 = items[k];
						if (stopsBundle(it2)) break;
						if (it2.type === "tag" && ["h2", "h3", "h4", "h5"].includes(it2.parse?.primary?.tag)) { lone = false; break; }
					}
					// a section heading after a slideshow its writer numbered with slide markers ends it, whatever follows later
					// (member_rule.slideshow_marker_heading_break; env CARMARKHEAD_OFF)
					{
						const smh = _mrB.slideshow_marker_heading_break;
						if (!lone && smh && smh.enabled !== false && (smh.types ?? []).includes(bundle.type) && (smh.levels ?? []).includes(p.tag)
							&& !(typeof process !== "undefined" && process.env && process.env[smh.env ?? "CARMARKHEAD_OFF"])
							&& bundle.memberItems.filter((m) => m && m.type === "tag" && (m.parse?.primary?.tag === "slide n" || (m.parse?.tags ?? []).some((t) => t.tag === "slide n"))).length >= (smh.min_markers ?? 2)) lone = true;
					}
					// (3) FOLLOWED BY ordinary section content (skip notes; an [image] front => false)
					const sectionTags = _mrB.lone_heading_follow_section_tags ?? ["video", "audio", "list"];
					let followSection = false;
					for (let k = j + 1; k < items.length; k++) {
						const it2 = items[k];
						if (it2.type === "black") { followSection = String(it2.text ?? "").trim().length > 0; break; }
						if (it2.type === "table") { followSection = true; break; }
						if (it2.type === "tag") {
							const pp = it2.parse?.primary;
							if (!pp) continue;
							if (pp.directive === "INSTRUCTION") continue;   // a retained note — keep scanning
							followSection = sectionTags.includes(pp.tag);   // [image]/front/etc => false (keep inside)
							break;
						}
					}
					// WITHIN-PANEL HEADING CLUSTER (OSOH501-01 panel 4). Inside a
					// NUMBERED-SERIES host (numbered_series_absorb), a lone heading that CONTINUES a
					// same-level heading run already captured since the last panel opener is that
					// panel's internal sub-heading cluster, never a section break — OSOH501's
					// [Accordion 4] holds [H5] Manaaki / [H5] Tika / [H5] Whanaungatanga: the first
					// two survive the LONE test (a sibling lies ahead) but the LAST is forward-lone
					// and would truncate the panel right before it (the human nests all three in
					// accContent). Scoped to numbered-series hosts only, so the shapeHover
					// section-break behaviour is untouched everywhere else. Env ACCNEST_OFF.
					let panelCluster = false;
					const _serCfg = _mrB.numbered_series_absorb;
					if (_serCfg && _serCfg.enabled !== false && (_serCfg.hosts ?? []).includes(bundle.type)
						&& !(typeof process !== "undefined" && process.env && process.env.ACCNEST_OFF)) {
						for (let k = bundle.memberItems.length - 1; k >= 0; k--) {
							const m = bundle.memberItems[k];
							if (m.type !== "tag") continue;
							const mt = m.parse?.primary?.tag;
							if (mt === bundle.type) break;              // reached the panel opener
							if (mt === p.tag) { panelCluster = true; break; }   // a same-level sibling already in this panel
						}
					}
					// a heading followed by a same-type request numbered 1 again starts a new set (member_rule.heading_numbered_restart; env HEADRESTART_OFF)
					{
						const hr = _mrB.heading_numbered_restart;
						if (hr && hr.enabled !== false && normaliser && (hr.types ?? []).includes(bundle.type) && (hr.levels ?? []).includes(p.tag)
							&& !(typeof process !== "undefined" && process.env && process.env[hr.env ?? "HEADRESTART_OFF"])) {
							let nx = null;
							for (let k = j + 1; k < items.length; k++) {
								const it2 = items[k];
								if (it2.type === "black" && !String(it2.text ?? "").trim()) continue;
								if (it2.type === "tag" && it2.parse?.primary?.directive === "INSTRUCTION") continue;
								nx = it2; break;
							}
							const spanOf = (it2) => String(it2?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").match(/\[[^\]]*\]/)?.[0] ?? "";
							const sameType = (it2) => it2 && it2.type === "tag" && it2.parse?.primary?.directive === "INTERACTIVE" && this.#widgetTypeFor(it2.parse.primary.tag, it2.parse.primary.alias, normaliser) === bundle.type;
							if (sameType(nx) && new RegExp(hr.restart_pattern, "i").test(spanOf(nx))) {
								const nRe = new RegExp(hr.number_pattern, "i");
								const reached = [...(bundle.openerItems ?? []), ...bundle.memberItems].some((m) => sameType(m) && Number(spanOf(m).match(nRe)?.[1] ?? 0) >= 2);
								if (reached) break;
							}
						}
					}
					if (lone && followSection && !isPanelLabel && !panelCluster && !this.#numberedPanelAhead(items, j, bundle, _mrB)) break;   // lone heading starts a new section → terminate the widget here (unless a same-type panel LABEL / an in-panel cluster member)
				}
			}

			// (new interactive) — when the open bundle belongs to an
			// [Activity N] and no new [Activity] has appeared, the human
			// developers build BOTH widgets inside ONE activity block
			// (bank policy same_activity_multi_widget; verified BLL155 1A:
			// carousel + [self check] = one activity). Absorb as an extra
			// widget type instead of splitting. Openerless inline bundles
			// still split.
			if (p?.directive === "INTERACTIVE") {
				const meta = DataService.Data.BoundaryBank._meta.member_rule;
				const extra = normaliser ? this.#widgetTypeFor(p.tag, p.alias, normaliser) : null;
				// BARE-SERIES BUNDLES NEVER SWALLOW ANOTHER WIDGET. This host has no opener of its
				// own — it was inferred from a numbered [Tab N]/[Slide N] series (#bareSeriesOpener) —
				// so there is no writer evidence that it extends past the next widget the writer DID
				// name. Every absorb rule below assumes an explicit invocation marked the widget's
				// start; the activity-scoped same_activity_multi_widget rule in particular would take
				// the follower as an extraType (in MXDB202-2.0 the inferred tabs bundle would swallow
				// the [self check] typing quiz that follows the third tab, the builder would then bail
				// on extraTypes, and readable body text would become a developer hand-off box).
				// Strictly NARROWING: it can only ever end an inferred bundle.
				if (bundle._bareSeries && extra !== null && extra !== bundle.type) break;
				// A MODAL CLOSER MEMBER ENDS THE WALK. "[close modal]" resolves to the same `modal`
				// INTERACTIVE tag as a real invocation, so a walk that reached one would ABSORB it via
				// the same-type path below and run straight on into the next section (MXFL301-5.0's
				// bundle would swallow two whole modal groups plus the following drop-down quiz and its
				// table; -3.0/-4.0 would run into the next accordion/alert). The closer is the writer's
				// own end delimiter — consume it IN RANGE (so it can never open a bundle of its own)
				// and stop. FENCED to a bundle with NO NUMBERED same-type member: EXPFUN04/05's BUILT
				// tile modals are numbered series whose 30+ interleaved closers are absorbed mid-walk
				// by design, and they keep the ordinary behaviour. A closer span carrying OTHER words
				// ("(stop at 4:01) [close modal]") surfaces that residue via bundle.instructions — the
				// standard red Writers Note — so a writer instruction riding the bracket is never
				// silently stripped. This check sits at the TOP of the INTERACTIVE-member block because
				// the same-type absorb below would otherwise capture the closer first. Data
				// member_rule.modal_gathering; env MODCLOSER_OFF.
				{
					const mgC = meta.modal_gathering;
					if (mgC && mgC.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env.MODCLOSER_OFF)
						&& (mgC.types ?? ["modal"]).includes(bundle.type)
						&& p.tag === bundle.canonTag) {
						const closerRe = new RegExp(mgC.closer_pattern, "i");
						const foldC = String(next.parse?.folded ?? "");
						if (closerRe.test(foldC) && !this.#modalHasNumberedMember(bundle, closerRe)) {
							const residue = foldC
								.replace(new RegExp(mgC.closer_strip_pattern ?? mgC.closer_pattern, "i"), "")
								.replace(/[\[\]]+/g, " ").replace(/\s+/g, " ").trim();
							if (residue) bundle.instructions.push(residue);
							j++;   // the closer stays INSIDE the consumed range — it opens nothing
							break;
						}
						// the tile set's pop-out marker («[modal that pops out when tile is clicked]») names the open modal
						// again: a no-op member, and the walk goes on to its content (modal_gathering.popout_marker_pattern;
						// env MODPOPMARK_OFF)
						if (mgC.popout_marker_pattern && new RegExp(mgC.popout_marker_pattern, "i").test(foldC)
							&& !String(next.blackAfter ?? "").trim()
							&& !(typeof process !== "undefined" && process.env && process.env[mgC.popout_marker_env ?? "MODPOPMARK_OFF"])) {
							continue;
						}
					}
				}
				// THE WRITER'S OWN CLOSER ENDS THE WIDGET. «[close clickdrop]», «[clickdrop ends]», «[flip card end]» resolve
				// to the open widget's own invocation tag with the close word as remainder, so the same-type absorb below
				// would take the closer as one more member and run on into the next heading and paragraphs. A bare closer
				// of this widget's own type is consumed IN RANGE and the walk stops — not for the excluded types (the modal
				// rule above) and not while the widget holds a numbered member of its own type (closers between numbered
				// panels). Data member_rule.own_closer_ends_walk; env OWNCLOSER_OFF.
				{
					const oc = meta.own_closer_ends_walk;
					if (oc && oc.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env[oc.env ?? "OWNCLOSER_OFF"])
						&& !(oc.exclude_types ?? []).includes(bundle.type)
						&& (p.tag === bundle.canonTag || (extra !== null && extra === bundle.type))
						&& !String(next.blackAfter ?? "").trim()
						&& new RegExp(oc.pattern, "i").test(String(next.parse?.folded ?? "").trim())) {
						const numRe = new RegExp(oc.numbered_pattern ?? "\\d");
						const numbered = [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])].some((m) =>
							m && m.type === "tag" && m.parse?.primary?.tag === p.tag && numRe.test(String(m.parse?.folded ?? "")));
						// the next widget of the same kind straight after the closer continues the writer's set (five
						// click-drops each closed in turn build as one set)
						let k = j + 1;
						while (k < items.length && items[k].type !== "tag" && !String(items[k].text ?? "").trim()) k++;
						const nx = items[k];
						const setGoesOn = oc.same_type_next_continues !== false && nx && nx.type === "tag"
							&& nx.parse?.primary?.tag === p.tag && !new RegExp(oc.pattern, "i").test(String(nx.parse?.folded ?? "").trim());
						// a numbered member holds the walk open only while the same widget follows the closer
						// (numbered_only_before_same_type; env NUMCLOSER_OFF)
						const nb = oc.numbered_only_before_same_type;
						const numberedHolds = numbered && !(nb && nb.enabled !== false
							&& !(typeof process !== "undefined" && process.env && process.env[nb.env ?? "NUMCLOSER_OFF"])
							&& !(nx && nx.type === "tag" && nx.parse?.primary?.tag === p.tag));
						// the closer after the last numbered panel is consumed in range but never handed to the panels' builder
						// as a member
						if (numbered && !numberedHolds && !setGoesOn) {
							if (oc.keeps_box_open !== false) bundle._postTableResume = true;
							j++;
							break;
						}
						if (!numberedHolds && !setGoesOn) {
							this.#collectMember(bundle, next, run);
							// the activity box that owns the widget stays open for what the writer typed after the closer
							// (the owner close site's hold; autoClose, the next opener or the upload button closes it)
							if (oc.keeps_box_open !== false) bundle._postTableResume = true;
							j++;
							break;
						}
					}
				}
				// INLINE MARKERS ([highlight text] → wordSelect/wordHighlighter) are NOT
				// standalone widgets — they mark text the human highlights INLINE on the
				// surrounding container. Inside an open widget they must be ABSORBED as a
				// plain member (never a terminator), so the host's text stays whole:
				// XGF9001's flip-card back "Being [highlight text] gifted means…" must
				// remain ONE back, not split into "Being" + an empty wordSelect. (Bank
				// policy member_rule.inline_markers.)
				if (extra !== null && (meta.inline_markers ?? []).includes(extra)) {
					this.#collectMember(bundle, next, run);
					continue;
				}
				// a word-hover marker inside a sentence of the panel stays in the panel (member_rule.standalone_inline_ride; env INFOTRIGRIDE_OFF)
				const _sir = meta.standalone_inline_ride;
				if (extra !== null && _sir && _sir.enabled !== false && (_sir.hosts ?? []).includes(bundle.type)
					&& (meta.standalone_inline_markers ?? []).includes(extra)
					&& items[j - 1]?.type === "tag" && items[j - 1].parse?.primary?.tag === "body" && (bundle.memberItems ?? []).includes(items[j - 1])
					&& !(typeof process !== "undefined" && process.env && process.env[_sir.env ?? "INFOTRIGRIDE_OFF"])) {
					this.#collectMember(bundle, next, run);
					continue;
				}
				// NESTED-INTERACTIVE ABSORB. A DIFFERENT-type interactive the writer authored INSIDE
				// this host's content (e.g. a [shape hover] typed inside an [Accordion 5] panel) is
				// ABSORBED as a NESTED sub-bundle rather than terminating the host outright (which is
				// what the default `break` at the foot of this block would otherwise do). The nested
				// widget is recursively swallowed into its own sub-bundle (its members ride along
				// inside the host's consumed range, so the main scanning loop never re-scans them
				// separately), and a {type:"nested"} marker is pushed into the host's members at the
				// nested widget's position. The host then keeps walking AFTER the nested widget, so a
				// later SAME-type continuation (e.g. the writer resuming "[Accordion 5]" content
				// further down, perhaps under a duplicate panel number) still rejoins the SAME host —
				// producing one single accordion container with the shapeHover nested inside one of
				// its panels, matching the finished page. MAP host->[nested types] (data
				// member_rule.nested_interactive_absorb) keeps this tight: for example, only
				// accordion->shapeHover is allowed, nothing broader. env NESTABSORB_OFF turns this
				// off, so a nested widget simply terminates the host.
				const nestList = (meta.nested_interactive_absorb ?? {})[bundle.type] ?? [];
				if (extra !== null && extra !== bundle.type && nestList.includes(extra)
					&& !(typeof process !== "undefined" && process.env && process.env.NESTABSORB_OFF)) {
					j = this.#absorbNestedSubBundle(bundle, items, j, next, extra, p, absolute, run, normaliser) - 1;
					continue;
				}
				// NUMBERED-SERIES CONTAINMENT (as in OSOH501-01). When the writer
				// authors an accordion as a NUMBERED panel series ([Accordion 1] … [Accordion 2] …
				// [Accordion 4]), the numbers are an explicit FORWARD GUARANTEE: everything between
				// [Accordion N] and [Accordion N+1] belongs to panel N — including a different-type
				// interactive the writer placed INSIDE the panel (a [modal] image set, a [tabs]
				// letter-nav, a [Click drop] values table). The human's finished pages group ALL the
				// numbered panels into one accordion and nest those widgets inside the panel's
				// accContent. So: while the HOST is a numbered series (a data-listed host type with a
				// numbered opener/member), a different-type INTERACTIVE invocation is absorbed as a
				// NESTED sub-bundle (the nested-interactive mechanism above) rather than terminating
				// the host — (a) ALWAYS when a LATER numbered same-type tag still lies ahead (the
				// between-panels rule, provably inside the series), and (b) after the LAST numbered
				// panel (tail) only when the series is real (>= min_panels numbered tags already
				// captured) — the tail window is still bounded by every existing terminator (lone
				// section heading / callout / [Activity] / [H1] / page boundary). Data
				// member_rule.numbered_series_absorb; env ACCNEST_OFF.
				// a slide holds everything up to the next slide (member_rule.numbered_slides_absorb; env SLIDESERIES_OFF)
				const slideEnd = extra !== null && extra !== bundle.type ? this.#slideHolds(items, j, bundle, extra, meta.numbered_slides_absorb) : 0;
				if (slideEnd && (meta.numbered_slides_absorb?.not_held ?? []).includes(extra)) {   // a hover marker is a word of the slide's own sentence, never a box in it
					this.#collectMember(bundle, next, run);
					const mm = bundle.memberItems, word = mm.at(-2), key = word?.type === "black" ? "text" : word?.parse?.primary?.tag === "body" ? "blackAfter" : null, def = /\[[^:\]]*:\s*([^\]]{3,})\]?\s*$/.exec(String(next.text ?? ""))?.[1]?.trim();
					if (mm.at(-1) === next && key && def && /\w\W*$/.test(String(word[key] ?? ""))) mm.splice(-2, 2, { ...word, [key]: String(word[key]).trimEnd() + "\uE000" + def + "\uE001 " + String(next.blackAfter ?? "").trim() });
					continue;
				}
				if (slideEnd) {
					j = this.#absorbNestedSubBundle(bundle, items.slice(0, slideEnd), j, next, extra, p, absolute, run, normaliser) - 1;
					continue;
				}
				const seriesCfg = meta.numbered_series_absorb;
				if (extra !== null && extra !== bundle.type && seriesCfg && seriesCfg.enabled !== false
					&& (seriesCfg.hosts ?? []).includes(bundle.type)
					&& !(typeof process !== "undefined" && process.env && process.env.ACCNEST_OFF)) {
					const numRe = new RegExp(
						(seriesCfg.numbered_pattern ?? "\\[\\s*{type}\\s+\\d+").replace("{type}", bundle.type),
						"i");
					const isNumbered = (m) => m && m.type === "tag"
						&& m.parse?.primary?.tag === bundle.type && numRe.test(String(m.text ?? ""));
					const panelsSoFar = [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])]
						.filter(isNumbered).length;
					// look AHEAD: does a later numbered same-type tag lie before a hard stop?
					let laterPanel = false;
					for (let k = j + 1; k < items.length; k++) {
						const it2 = items[k];
						if (it2.type !== "tag") continue;
						const pp = it2.parse?.primary;
						if (!pp) continue;
						if (pp.tag === bundle.type && numRe.test(String(it2.text ?? ""))) { laterPanel = true; break; }
						if (pp.tag === "h1" || pp.tag === "activity" || absolute.has(pp.tag)
							|| pp.directive === "PAGE_BOUNDARY" || pp.directive === "CONTAINER_CLOSE") break;
					}
					const tailOk = (seriesCfg.tail !== false) && panelsSoFar >= (seriesCfg.min_panels ?? 2);
					if ((laterPanel && panelsSoFar >= 1) || tailOk) {
						j = this.#absorbNestedSubBundle(bundle, items, j, next, extra, p, absolute, run, normaliser) - 1;
						continue;
					}
				}
				// THE DROPBOX SPLIT. The student file-upload DROPBOX is never part of another
				// activity's basket, in EITHER direction: a dropbox marker merged in as a phantom
				// "second widget" makes every builder bail on the mixed basket (BLL156's clean
				// three-video carousel would be refused because the upload button at the end of the
				// activity is mis-filed as a second widget), AND the trapped dropbox never reaches the
				// upload-box builder. No bundle that builds carries one. So instead of the
				// same_activity_multi_widget absorb below sweeping the marker into the host's
				// extraTypes, the walk terminates: the host builds clean and the dropbox opens its OWN
				// bundle, which #ddUploadBox turns into the gold's "Upload to dropbox" button. The
				// discriminator is the upload box's OWN predicate pair, read live from the dropDown
				// template block so the two rules can never drift: deny = opener_deny_pattern ("drop
				// box"), minus the upload_box opener_exclude_pattern ("alert" — an [alert dropbox] is a
				// REVEAL box, CEDT101, and keeps its ordinary behaviour). ONE DIRECTION ONLY: the
				// reverse arm (a dropbox-opener HOST releasing its foreign followers) would lose the
				// writer's paired "No" button on ENGI401 — the freed [Modal] reaches the single-URL
				// button path, which silently drops an unplaceable [button] member — while its dropbox
				// box still declines, so it is not applied (see the data doc).
				// Data member_rule.dropbox_never_merges; env DBXSPLIT_OFF.
				{
					const dbx = meta.dropbox_never_merges;
					if (dbx && dbx.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env.DBXSPLIT_OFF)
						&& extra === "dropDown" && bundle.type !== "dropDown") {
						const ddTpl = DataService.Data.EmitTemplates.interactive_builders?.dropDown ?? {};
						const deny = new RegExp(ddTpl.opener_deny_pattern ?? "drop\\s*box", "i");
						const excl = new RegExp(ddTpl.upload_box?.opener_exclude_pattern ?? "\\balert\\b", "i");
						const own = String(next.text ?? "");
						// the follower is the student upload area → the host's walk ends here
						if (deny.test(own) && !excl.test(own)) {
							// the writer's lead-in to an upload area typed with a listed alias (the plain / [Body] lines the walk took straight before it) goes
							// back to the page (member_rule.dropbox_never_merges.release_lead; env DBXLEAD_OFF)
							const rl = dbx.release_lead;
							if (rl && rl.enabled !== false
								&& (rl.follower_aliases ?? []).includes(String(next.parse?.primary?.alias ?? "").toLowerCase())
								&& !(typeof process !== "undefined" && process.env && process.env[rl.env || "DBXLEAD_OFF"])) {
								const tt = rl.text_tags ?? ["body"];
								const isLead = (x) => !!x && x.consumedBy === undefined
									&& ((x.type === "black" && String(x.text ?? "").trim() !== "")
										|| (x.type === "tag" && tt.includes(x.parse?.primary?.tag) && x.parse?.primary?.directive !== "INTERACTIVE"));
								while (j - 1 > bundle.startIndex && bundle.memberItems.length > 1
									&& bundle.memberItems[bundle.memberItems.length - 1] === items[j - 1] && isLead(items[j - 1])) {
									bundle.memberItems.pop();
									j--;
								}
							}
							break;
						}
					}
				}
				// SAME widget type = a CONTINUATION (multi-panel: accordion strips,
				// flip-card decks) — always absorbed so the panels stay one bundle.
				// A DIFFERENT type = a new widget; absorbed only when this bundle
				// belongs to a REAL [Activity N] (BLL155 carousel + selfCheck = one
				// activity). Otherwise it TERMINATES — as in XGF9001, where a flipCard
				// must NOT swallow the following accordion + the rest of the page.
				// THE NEW ACTIVITY ID ENDS THE WALK. A follower whose OWN bracket opens a DIFFERENT activity
				// ('[Activity 3B – self marking type the answer]' inside Activity 3A's walk — the MX family types the activity id
				// and the widget in one bracket, so the tag resolves to the widget and the absolute [activity] break below never
				// sees it) is a new activity, not another widget of this one: the walk ends and the follower opens its own
				// bundle (its id read from the same bracket, as 3A's was). The gold keeps the two activities apart. Data
				// member_rule.new_activity_id_terminates {enabled, pattern}; env ACTIDSPLIT_OFF.
				{
					const nai = meta.new_activity_id_terminates;
					// The owner lookback (owner_lookback; env ACTIDOWNER_OFF): a bundle opened UNDER a separate [Activity N]
					// opener has no activityId during the walk — the nearest activity opener before it lends its id
					let naiId = bundle.activityId;
					const olb = nai?.owner_lookback;
					if (!naiId && olb && olb.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env[olb.env || "ACTIDOWNER_OFF"])) {
						// the lookback never crosses a page boundary the splitter consumed either: the first
						// item after it carries the boundary (opener_rule.page_boundary_stop; env OPENERPAGE_OFF)
						const _pbsL = DataService.Data.BoundaryBank?._meta?.opener_rule?.page_boundary_stop;
						const _pbsLOn = !!_pbsL && _pbsL.enabled !== false
							&& !(typeof process !== "undefined" && process.env && process.env[_pbsL.env || "OPENERPAGE_OFF"]);
						for (let b = (bundle.startIndex ?? j) - 1, n = 0; b >= 0 && n < (olb.max_back ?? 60); b--, n++) {
							const p = items[b]?.type === "tag" ? items[b].parse?.primary : null;
							const _boundaryItem = _pbsLOn && items[b]?._afterPageBoundary === true;
							if (!p) { if (_boundaryItem) break; continue; }
							if (p.directive === "PAGE_BOUNDARY" || p.directive === "INTERACTIVE") break;
							if (p.tag === "activity" && p.directive === "CONTAINER_OPEN") { naiId = items[b].parse.numbers?.[0] ?? null; break; }
							if (_boundaryItem) break;
						}
					}
					if (nai && nai.enabled !== false && naiId
						&& !(typeof process !== "undefined" && process.env && process.env.ACTIDSPLIT_OFF)) {
						const mm = new RegExp(nai.pattern ?? "\\[\\s*Activity\\s+([0-9]+[A-Za-z]?)\\b", "i").exec(String(next.text ?? ""));
						if (mm && mm[1].toUpperCase() !== String(naiId).trim().toUpperCase()) break;
					}
				}
				const sameType = extra !== null && extra === bundle.type;
				// A DIFFERENT-type DISPLAY/narration follower (display_terminator_types —
				// speechBubble/flipCard/tabs) is a NEW presentational SECTION, not another step of
				// the same activity's task. The finished page CLOSES the activity and renders the
				// follower OUTSIDE it, as its own separate element (a consistent pattern in the human
				// build for these particular widget types). Terminate instead of
				// absorbing — the follower then starts its OWN bundle, resolved either by the
				// activity look-back as free-body content (it simply stops once it reaches the
				// already-consumed original widget), or, if a new [Activity] tag intervenes first,
				// that tag's absolute terminator opens a brand NEW activity container for it (this
				// already happens naturally — the loop breaks at [activity] before reaching the
				// widget). TASK-style followers (typing/dropQuiz/reorder/mcq — usually kept inside
				// the SAME activity) and same-type continuations are unaffected by this rule. Data:
				// member_rule.{same_activity_display_terminates, display_terminator_types}; env
				// ACTSPLIT_OFF.
				const displayTerminates = meta.same_activity_display_terminates
					&& !(typeof process !== "undefined" && process.env && process.env.ACTSPLIT_OFF)
					&& extra !== null && !sameType
					&& (meta.display_terminator_types ?? []).includes(extra);
				// a task typed straight after a self-contained quiz is its own activity (member_rule.task_follower_terminates; env TASKFOLLOWSPLIT_OFF)
				const tft = meta.task_follower_terminates;
				if (tft && tft.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[tft.env || "TASKFOLLOWSPLIT_OFF"])
					&& extra !== null && !sameType && (tft.open_types ?? []).includes(bundle.type) && (tft.follower_types ?? []).includes(extra)) {
					run.AddNote("info", "InteractiveScanner", `${bundle.activityId ? "Activity " + bundle.activityId : bundle.type}: the task follower [${p.tag}] (${extra}) closes the ${bundle.type} capture (task_follower_terminates).`);
					break;
				}
				// a quiz typed after a request no builder knows (�[Frame these boxes &]� and its table) is its own capture (quiz_after_request; env QUIZAFTERASK_OFF)
				const qar = tft?.quiz_after_request;
				if (qar && qar.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[qar.env || "QUIZAFTERASK_OFF"])
					&& extra !== null && (qar.open_types ?? []).includes(bundle.type) && (qar.follower_types ?? []).includes(extra)) {
					run.AddNote("info", "InteractiveScanner", `${bundle.activityId ? "Activity " + bundle.activityId : bundle.type}: the quiz request [${p.tag}] closes the capture before it (quiz_after_request).`);
					break;
				}
				// the widget whose tag was read below the character's bubble is never part of the bubble (opener_rule.character_before_data)
				if (next._belowCharacter && bundle.type === "speechBubble") break;
				if (meta.same_activity_multi_widget && normaliser && !displayTerminates
					&& (sameType || bundle.activityId)) {
					(bundle.extraTypes ??= []).push(extra);
					this.#collectMember(bundle, next, run);
					run.AddNote("info", "InteractiveScanner",
						`${bundle.activityId ? "Activity " + bundle.activityId : bundle.type}: additional widget [${p.tag}] absorbed (${bundle.type} + ${extra}).`);
					continue;
				}
				if (displayTerminates) {        // display/narration follower → activity closes here
					run.AddNote("info", "InteractiveScanner",
						`${bundle.activityId ? "Activity " + bundle.activityId : bundle.type}: the display follower [${p.tag}] (${extra}) closes the ${bundle.type} capture (display_terminator_types).`);
					break;
				}
				// CONVERSATION + clickDrop reveal: a CONVERSATION-style speechBubble absorbs an
				// immediately-following clickDrop as its own inline response — the writer's "Click to
				// see its response:" instruction plus a [Click drop] (front/drop) tag together form
				// the LAST turn of the conversation. The conversation builder renders it as that last
				// bubble's CLICK reveal (following the Writers Template's literal [Click drop]
				// instruction, rather than a hover interaction, since a hover can't be reliably
				// derived from the source document). Narrow: only a speechBubble whose invocation
				// carries the "Conversation layout" cue absorbs a clickDrop this way, and only ONE;
				// the clickDrop's [front]/[drop] members are then collected as usual, and a following
				// [body] still terminates per the FACE / REVEAL member terminator rule above. Data:
				// member_rule.conversation_absorbs_clickdrop.
				if (extra === "clickDrop" && bundle.type === "speechBubble"
					&& (meta.conversation_absorbs_clickdrop ?? true)
					&& [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])].some((m) =>
						m.type === "tag" && /conversation/i.test(String(m.text ?? "")))) {
					(bundle.extraTypes ??= []).push(extra);
					this.#collectMember(bundle, next, run);
					continue;
				}
				break;
			}
			// (new [Activity N]) — absolute
			if (p?.tag === "activity" || next.parse.tags.some((t) => t.tag === "activity")) break;
			// HINT TITLE — the writer's own [Title] for a [Hint Button].
			// [Title] resolves to primary tag `title bar` / SECTION_MARKER, and `title bar`
			// is an ABSOLUTE terminator, so a writer who puts the hint's title in its OWN
			// paragraph (TEDC402, SSEA203) would end the walk immediately and the bundle capture
			// NOTHING — while a writer who puts it on the ADJACENT line (HPRE203, SSOG103) keeps
			// it, because there the two tags merge into one red span. Such "bare invocation"
			// hints are a CAPTURE FAILURE, not empty widgets. Swallow it as the hint's TITLE
			// instead. FOUR conditions, all required, so a genuine page title bar can never be
			// stolen: the bundle is HINT-family, it has captured NOTHING yet (the title
			// immediately follows the opener), the folded form is exactly "[title]" (a real
			// page bar folds to "[title bar]"), and the blackAfter is non-empty and short.
			// The accordion/clickDrop/flipCard title-stops are untouchable BY CONSTRUCTION
			// through the `types` gate. Data member_rule.hint_title_member; env HINTTITLE_OFF.
			if (p && absolute.has(p.tag) && this.#hintTitleMember(bundle, next, p)) {
				this.#collectMember(bundle, next, run);
				continue;
			}
			// a slide's own [Title], directly after its slide tag, is the slide's title
			// (member_rule.slide_heading_member; env SLIDEHEADMEM_OFF)
			if (p && absolute.has(p.tag) && this.#slideHeadingMember(bundle, next)) {
				this.#collectMember(bundle, next, run);
				continue;
			}
			// TITLE PANEL DELIMITER — the writer's numbered [title N] is an
			// accordion PANEL marker, not a page title bar: swallow it as a member (the
			// CHFUN05 dialect; see #titlePanelMember). env ACCTITLEMEM_OFF.
			if (p && absolute.has(p.tag) && this.#titlePanelMember(bundle, next, p)) {
				this.#collectMember(bundle, next, run);
				continue;
			}
			// a coloured box the writer opens inside a panel («[purple coloured box]» … «[end coloured box]», ENGJ302 lesson 4)
			// is panel content: while it is open its closer is a member, not the end of the widget (member_rule.panel_box;
			// env ACCPANELBOX_OFF)
			const _pbx = DataService.Data.BoundaryBank?._meta?.member_rule?.panel_box;
			if (p && _pbx && _pbx.enabled !== false && (_pbx.hosts ?? []).includes(bundle.type)
				&& !(typeof process !== "undefined" && process.env && process.env[_pbx.env ?? "ACCPANELBOX_OFF"])) {
				if (p.tag === (_pbx.close_tag ?? "end alert")) {
					// the box is open when the last box tag among the members is its opener
					const _pbRe = new RegExp(_pbx.open_match, "i");
					const _last = [...(bundle.memberItems ?? [])].reverse().find((m) => m && m.type === "tag"
						&& ((m.parse?.primary?.tag === (_pbx.open_tag ?? "shape n") && _pbRe.test(String(m.text ?? "")))
							|| m.parse?.primary?.tag === (_pbx.close_tag ?? "end alert")));
					if (_last && _last.parse?.primary?.tag !== (_pbx.close_tag ?? "end alert")) {
						this.#collectMember(bundle, next, run);
						continue;
					}
				}
			}
			// the bank's absolute terminator list (alert, important,
			// end activity, page boundaries, section markers, h1 …)
			if (p && absolute.has(p.tag)) break;
			// the closer of a widget this bundle absorbed as an extra ends only that widget (member_rule.inner_closer; env
			// INNERCLOSE_OFF): «[End Hint]» inside a drop-down quiz whose hints the quiz absorbed
			if (p?.directive === "CONTAINER_CLOSE") {
				const ic = DataService.Data.BoundaryBank?._meta?.member_rule?.inner_closer;
				const inner = String(p.tag ?? "").replace(/^end\s+/i, "");
				const mh = ic?.more_hosts;
				const hosts = [...(ic?.hosts ?? []), ...(mh && !(typeof process !== "undefined" && process.env && process.env[mh.env ?? "MCQQBLOCK_OFF"]) ? (mh.hosts ?? []) : [])];
				if (ic && ic.enabled !== false && hosts.includes(bundle.type)
					&& !(typeof process !== "undefined" && process.env && process.env[ic.env ?? "INNERCLOSE_OFF"])
					&& inner !== String(p.tag ?? "") && inner !== bundle.type && (bundle.extraTypes ?? []).includes(inner)) {
					this.#collectMember(bundle, next, run);
					continue;
				}
			}
			if (p?.directive === "CONTAINER_CLOSE") break;   // explicit close ends the open container (over-capture #3)
				if (p?.directive === "PAGE_BOUNDARY") break;   // belt & braces
			// conditional terminators: h2–h5 per the widget's flag — EXCEPT the pop-out's
			// own content heading: see #modalHeadingMember. (The modal CLOSER
			// walk-stop lives at the top of the INTERACTIVE-member block above — a
			// same-type member never reaches this far down.)
			if (p && ["h2", "h3", "h4", "h5"].includes(p.tag) && this.#headedQuestion(bundle, items, j, absolute)) {
				// the first question's own heading, typed over the request, goes into the quiz with the others
				const led = bundle.activityLeadItems ?? [], first = led[led.length - 1];
				if (!bundle._headed && first?.type === "tag" && first.parse?.primary?.tag === p.tag && /^\W*\d{1,2}[.)]\s/.test(String(first.blackAfter ?? "")) && /^\W*\d{1,2}[.)]\s/.test(String(next.blackAfter ?? ""))) { bundle.activityLeadItems = led.slice(0, -1); bundle.memberItems.splice(1, 0, first); }
				bundle._headed = true;
				this.#collectMember(bundle, next, run);
				continue;
			}
			if (p && ["h2", "h3", "h4", "h5"].includes(p.tag) && headingTerminates) {
				if (!this.#modalHeadingMember(bundle, items, j, p, absolute)) break;
				this.#collectMember(bundle, next, run);
				continue;
			}

			// not a terminator → swallowed as a member
			this.#collectMember(bundle, next, run);
		}
		return j;
	};

	/**
	 * Is the heading at items[j] a quiz question's own («[H5] Participle (describing a noun)» over its question, or the question itself:
	 * «[H3] 2. What matters most …?»)? What stands under it, up to the next heading, request or section tag, holds lettered choices from
	 * A and an answer mark or a pop-out. Data member_rule.quiz_headed_questions {enabled, env QUIZHEADED_OFF, open_types, choice_pattern, sign_pattern, inner_tags}.
	 */
	static #headedQuestion(bundle, items, j, absolute) {
		const c = DataService.Data.BoundaryBank?._meta?.member_rule?.quiz_headed_questions;
		if (!c || c.enabled === false || !(c.open_types ?? []).includes(bundle.type) || (typeof process !== "undefined" && process.env && process.env[c.env ?? "QUIZHEADED_OFF"])) return false;
		if (c.not_openers && [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? []).slice(0, 1)].some((m) => new RegExp(c.not_openers, "i").test(String(m?.text ?? "")))) return false;
		const choice = new RegExp(c.choice_pattern, "i"), sign = new RegExp(c.sign_pattern, "i"), letters = []; let signed = false;
		for (let k = j + 1; k < items.length; k++) {
			const it = items[k];
			if (it.type === "table") return false;
			if (it.type === "tag") {
				const t = it.parse?.primary?.tag;
				if (t && !(c.inner_tags ?? []).includes(t)) break;
				if (sign.test(String(it.text ?? ""))) signed = true;
			}
			for (const ln of String((it.type === "tag" ? it.blackAfter : it.text) ?? "").split("\n")) { const m = choice.exec(ln); if (m) letters.push(m[1].toLowerCase()); }
		}
		return signed && letters.length >= 2 && (letters[0] === "a" ? letters[1] === "b" : letters[0] === "1" && /^\W*\d{1,2}[.)]\s/.test(String(items[j].blackAfter ?? "")));
	}

	/** Does this modal bundle already hold a NUMBERED same-type member?
	 *  The numbered-series discriminator the gathering rules fence on: EXPFUN04/05's
	 *  built tile dialect is numbered and keeps its ordinary behaviour. The digit must sit
	 *  INSIDE THE SAME BRACKET as the modal word (data numbered_pattern — a lookahead
	 *  pair, so "[3 Click modal XL…]" counts with the digit BEFORE the word): a bare
	 *  /\d/ over the whole fold would read the "4" in a co-tag "[Modal] [H4]" (ENGI202) and
	 *  the "2" in a parenthetical "(same as in FUNdamental phase 2)" (ENFUN07) as
	 *  series evidence. */
	static #modalHasNumberedMember(bundle, closerRe) {
		const mg = DataService.Data.BoundaryBank._meta.member_rule.modal_gathering ?? {};
		const numRe = new RegExp(mg.numbered_pattern
			?? "\\[(?=[^\\]]*(?:modal|pop\\s*-?\\s*out|popout))(?=[^\\]]*\\d)[^\\]]*\\]", "i");
		for (const m of [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])]) {
			if (!m || m.type !== "tag") continue;
			if (m.parse?.primary?.tag !== bundle.canonTag) continue;
			const f = String(m.parse?.folded ?? "");
			if (closerRe && closerRe.test(f)) continue;
			if (numRe.test(f)) return true;
		}
		return false;
	};

	/** Is this modal bundle's kept trailing media SAFE to keep? True only
	 *  when the INVOCATION carries a plausible trigger label on its own tail — the
	 *  label+video dialect's precondition, tested with the BUILDER'S OWN label rules read live
	 *  (label_max_words from interactive_builders.modal.modal_sets, so the two never drift):
	 *  non-empty, within the word cap, not a bare URL, not itself a bracketed instruction. A
	 *  label-less bundle cannot build, and keeping media in a bundle that then declines LOSES
	 *  the rendered embed into dump text. */
	static #modalTrailKeep(bundle) {
		// Only a trailing VIDEO is kept — the gold-backed dialect is label+video, and
		// #modalPushPart has no audio role, so a kept trailing AUDIO in a declining
		// bundle would vanish into dump text (as MXEO301's player would). Data
		// member_rule.trailing_media_keep_tags.
		const mr = DataService.Data.BoundaryBank._meta.member_rule ?? {};
		const keepTags = mr.trailing_media_keep_tags ?? ["video"];
		const last = (bundle.memberItems ?? [])[(bundle.memberItems ?? []).length - 1];
		if (!last || last.type !== "tag" || !keepTags.includes(last.parse?.primary?.tag)) return false;
		// A TABLE-carrying bundle is a different dialect the builder mostly declines
		// (PES1008's info-box table: its kept video would become a note line) —
		// the pop is the safe default there.
		if ((bundle.tables ?? []).length) return false;
		let inv = null;
		for (const m of [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])]) {
			if (m && m.type === "tag" && m.parse?.primary?.tag === bundle.canonTag
				&& m.parse?.primary?.directive === "INTERACTIVE") { inv = m; break; }
		}
		if (!inv) return false;
		const tail = String(inv.blackAfter ?? "")
			.replace(/\u{1f534}\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}/gu, "")
			.replace(/\*+/g, "").trim();
		if (!tail) return false;
		if (/https?:\/\//i.test(tail) || /\[[^\]]*\]/.test(tail)) return false;
		const maxWords = DataService.Data.EmitTemplates?.interactive_builders?.modal
			?.modal_sets?.label_max_words ?? 9;
		return tail.split(/\s+/).length <= maxWords;
	};

	/** THE POP-OUT'S OWN CONTENT HEADING. Modal has no boundary-bank entry, so headings
	 *  TERMINATE its member walk by default — and the writers' dominant pop-out shapes put
	 *  a heading at the TOP of the pop-out's own content: "[Modal 1 Image] → [H3] Threading
	 *  Beads → [Body] …" (MXDI101, MXEX201) and "[modal] How do I convert? → [H5] → body
	 *  → video → [close modal]" (MXFL301/MXFU301/BLL243). Stopping dead at the heading
	 *  would ship the bundle as a ONE-MARKER hand-off box and render the pop-out's content
	 *  as loose body text.
	 *
	 *  A heading is CAPTURED as modal content only under these fences:
	 *   (a) NEVER when the next unconsumed item is a same-type marker — that heading is
	 *       the NEXT set's label / a between-group section heading (XGF9003's hover
	 *       matrix, whose [H2] labels sit directly before each [Pop-out], keeps its
	 *       exact shape BY CONSTRUCTION — the gold builds a shapeHover there);
	 *   (b) ARM-N: the bundle already holds a NUMBERED same-type member (the writer is
	 *       keying sets by number), ONE heading per set (a second
	 *       heading since the last same-type marker is the section resuming → terminate);
	 *   (c) ARM-C: a modal CLOSER lies AHEAD within the lookahead — the writer told us
	 *       where the widget ends, so headings up to it are content (multi-step pop-outs
	 *       keep all their [H5] steps). The ahead-scan stops at absolute terminators,
	 *       activity tags, different-type INTERACTIVE invocations and page boundaries,
	 *       so a LONE modal with no series evidence (ENGS102-2.0, whose following [H3]
	 *       is genuinely the next section) terminates as usual.
	 *  Data member_rule.modal_gathering; env MODHEADMEM_OFF. */
	static #modalHeadingMember(bundle, items, j, p, absolute) {
		const mg = DataService.Data.BoundaryBank._meta.member_rule.modal_gathering;
		if (!mg || mg.enabled === false) return false;
		if (typeof process !== "undefined" && process.env && process.env.MODHEADMEM_OFF) return false;
		if (!(mg.types ?? ["modal"]).includes(bundle.type)) return false;
		const closerRe = new RegExp(mg.closer_pattern, "i");
		// (a) heading directly followed by a same-type marker = the next set's label
		let k = j + 1;
		while (k < items.length && items[k]
			&& ((items[k].type === "black" && !String(items[k].text ?? "").trim()) || items[k].consumedBy)) k++;
		const nx = items[k];
		if (nx && nx.type === "tag" && nx.parse?.primary?.directive === "INTERACTIVE"
			&& nx.parse.primary.tag === bundle.canonTag) return false;
		// (b0) ARM-N FORWARD: in a numbered series whose NEXT numbered marker, or the series' end closer, lies ahead before
		// any hard stop, every heading up to it is the open set's content — the number is the writer's forward guarantee
		// (a tile set's pop-out carries several [H5] sections). Data modal_gathering.numbered_forward; env MODNUMFWD_OFF.
		const nf = mg.numbered_forward;
		if (nf && nf.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[nf.env ?? "MODNUMFWD_OFF"])
			&& this.#modalHasNumberedMember(bundle, closerRe)) {
			const numRe = new RegExp(mg.numbered_pattern ?? "\\[(?=[^\\]]*modal)(?=[^\\]]*\\d)[^\\]]*\\]", "i");
			const endRe = mg.closer_close_pattern ? new RegExp(mg.closer_close_pattern, "i") : null;
			const capF = Math.min(items.length, j + 1 + (nf.lookahead ?? mg.lookahead ?? 40));
			for (let a = j + 1; a < capF; a++) {
				const itA = items[a];
				if (!itA || itA.consumedBy || itA.type !== "tag") continue;
				const pa = itA.parse?.primary;
				if (!pa) continue;
				const fa = String(itA.parse?.folded ?? "");
				if (pa.directive === "INTERACTIVE" && pa.tag === bundle.canonTag && numRe.test(fa)) return true;
				if (pa.directive === "CONTAINER_CLOSE" && endRe && endRe.test(fa)) return true;
				if (absolute && absolute.has(pa.tag)) break;
				if (pa.tag === "activity" || itA.parse?.tags?.some((t) => t.tag === "activity")) break;
				if (pa.directive === "INTERACTIVE" && pa.tag !== bundle.canonTag) break;
				if (pa.directive === "PAGE_BOUNDARY" || pa.directive === "CONTAINER_OPEN" || pa.directive === "SECTION_MARKER") break;
			}
		}
		// (b) ARM-N — numbered series, one heading per set
		if (this.#modalHasNumberedMember(bundle, closerRe)) {
			for (let m = (bundle.memberItems ?? []).length - 1; m >= 0; m--) {
				const mm = bundle.memberItems[m];
				if (!mm || mm.type !== "tag") continue;
				const mp = mm.parse?.primary;
				if (mp?.tag === bundle.canonTag) return true;              // no heading since the last marker
				if (["h2", "h3", "h4", "h5"].includes(mp?.tag)) return false;   // second heading → section resumes
			}
			return true;
		}
		// (c) ARM-C — a modal closer ahead bounds the capture
		const closeRe = mg.closer_close_pattern ? new RegExp(mg.closer_close_pattern, "i") : null;
		const cap = Math.min(items.length, j + 1 + (mg.lookahead ?? 40));
		for (let a = j + 1; a < cap; a++) {
			const itA = items[a];
			if (!itA || itA.consumedBy) continue;
			if (itA.type !== "tag") continue;
			const pa = itA.parse?.primary;
			if (!pa) continue;
			const fa = String(itA.parse?.folded ?? "");
			if (pa.directive === "INTERACTIVE" && pa.tag === bundle.canonTag && closerRe.test(fa)) return true;
			if (pa.directive === "CONTAINER_CLOSE" && closeRe && closeRe.test(fa)) return true;
			if (absolute && absolute.has(pa.tag)) return false;
			if (pa.tag === "activity" || itA.parse?.tags?.some((t) => t.tag === "activity")) return false;
			if (pa.directive === "INTERACTIVE" && pa.tag !== bundle.canonTag) return false;
			if (pa.directive === "PAGE_BOUNDARY" || pa.directive === "CONTAINER_OPEN"
				|| pa.directive === "SECTION_MARKER" || pa.directive === "CONTAINER_CLOSE") return false;
		}
		return false;
	};

	/**
	 * THE HEADING-THEN-TABLE SHAPE AFTER AN EMPTY TYPED-WIDGET INVOCATION TAKES THE OWNER FORM.
	 *
	 * A task-typed invocation with no activity opener before it (`[interactive: drag and
	 * drop]`, `[Interactive activity]`) or with its id embedded in the span
	 * (`[Activity 2C][drag and drop]`) is followed by the writer's `[H3]` title, an
	 * instruction paragraph and the widget's TABLE. Headings terminate the member walk, so
	 * the bundle holds only its invocation: skip_empty would render no box, the heading
	 * and prose would ship free and the table as a kept <table>. The gold boxes the section —
	 * <h3> title + <p> + the BUILT widget.
	 *
	 * The rule fires ONLY when every one of these holds: the bundle's type is listed, it has
	 * no owner, it captured no table and no member beyond its invocation, the walk stopped at
	 * a listed heading, and — within max_between blank / prose / `[body]` / `[list]` /
	 * instruction items — a TABLE follows before anything else (another opener, a marker, a
	 * media element or a consumed item ends the look-ahead with no change). Then the bundle
	 * becomes an OWNED bundle in the `_aliasElementOwner` shape: a synthetic bare owner
	 * (an embedded `[Activity 2C]` id keeps its number; an id-less one takes the
	 * positional letter), the heading + prose become activityLeadItems (ContentConverter's
	 * lead loop renders the <h3> title and the free prose inside the box), instruction spans
	 * join the bundle's instructions (the red Writers Note before the widget), and the member
	 * walk resumes AT the table so it is captured as the widget's data (the dragAndDrop
	 * builders then build it). The lead items sit inside [startIndex, endIndex)
	 * and are consumed by the caller's ownership-marking loop like every other member.
	 *
	 * Data: BoundaryBank._meta.opener_rule.heading_table_owner   Env: HEADTABLE_OFF
	 *
	 * @param {Object} bundle           - the bundle whose members were just collected
	 * @param {Array}  items            - the page items
	 * @param {number} i                - the invocation's index
	 * @param {boolean} headingTerminates - the widget's heading_is_terminator flag
	 * @param {Set}    absolute         - the absolute terminator set
	 * @param {Object} run              - the conversion run
	 * @param {Object} normaliser       - the tag normaliser
	 */
	/** A widget tag at items[j] that the activity's own end (a button) and then a section heading (opener_rule.later_section_widget)
	 *  separate from the unnamed activity opener at items[i] belongs to that later section, not to the opener. */
	static #laterSectionWidget(items, i, j) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.later_section_widget;
		if (!cfg || cfg.enabled === false) return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "IQDASHLEAD_OFF"]) return false;
		const heads = new Set((cfg.heading_tags ?? ["h2", "h3"]).map((t) => String(t).toLowerCase()));
		// only after the activity's own end (a button tag listed in button_tags, the writer's «Complete activity 3A …» line)
		const btns = new Set((cfg.button_tags ?? ["button"]).map((t) => String(t).toLowerCase()));
		let ended = !(cfg.button_tags ?? ["button"]).length;
		for (let q = i + 1; q < j; q++) {
			const x = items[q], t = String(x.parse?.primary?.tag ?? "").toLowerCase();
			if (x.type !== "tag") continue;
			if (btns.has(t)) ended = true;
			else if (ended && heads.has(t)) return true;
		}
		return false;
	}

	static #headingTableOwner(bundle, items, i, headingTerminates, absolute, run, normaliser) {
		const cfg = DataService.Data.BoundaryBank?._meta?.opener_rule?.heading_table_owner;
		if (!cfg || cfg.enabled === false) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "HEADTABLE_OFF"]) return;
		if (!(cfg.types ?? []).includes(bundle.type)) return;
		if ((bundle.extraTypes ?? []).length) return;
		if ((bundle.tables ?? []).length) return;
		const inv = items[i];
		if ((bundle.memberItems ?? []).some((m) => m !== inv)) return;
		const headTags = new Set((cfg.heading_tags ?? ["h1", "h2", "h3", "h4", "h5", "h6", "heading"]).map((t) => String(t).toLowerCase()));
		// The OWNED half (data owned_bundles; env HEADTABLEOWNED_OFF): a real `[Activity N]` opener (or the
		// synthetic owner) already owns the bundle and its walk still ended at the heading — the box would be EMPTY.
		// The owner stays; the heading + prose are appended to its lead. An opener with its own title tail, or a lead
		// that already holds a heading, is left alone — under the lead loop's first-line-is-the-title rule the
		// heading after the invocation would otherwise demote to prose.
		const owned = bundle.activityOwner !== undefined;
		const oc = cfg.owned_bundles;
		const ocOn = !!oc && oc.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[oc.env || "HEADTABLEOWNED_OFF"]);
		if (owned) {
			if (!ocOn) return;
			// the tail is the writer's title unless it is empty, the box's id, or the bare id the
			// owner_id_from_tail rule recovers later in the scan (`[Activity] **6A**`)
			const tail = String(bundle.activityOwner.blackAfter ?? "").replace(/[*\s]+/g, "");
			if (tail && tail.toUpperCase() !== String(bundle.activityId ?? "").toUpperCase() && !/^\d{1,2}[A-Za-z]?$/.test(tail)) return;
			if ((bundle.activityLeadItems ?? []).some((x) => x && x.type === "tag" && headTags.has(String(x.parse?.primary?.tag ?? "").toLowerCase()))) return;
		}
		const betweenTags = new Set((cfg.between_tags ?? ["body", "list"]).map((t) => String(t).toLowerCase()));
		// A media element between the heading and the table (`[image]` — WJFUN109 1B) is the box's own lead media (the lead_media rule renders it inside the box)
		const betweenMedia = new Set(((ocOn && oc.between_media_tags) || []).map((t) => String(t).toLowerCase()));
		const maxBetween = cfg.max_between ?? 6;
		const _lineCap = (cfg.max_between_lines && !owned && bundle.activityId == null && !(typeof process !== "undefined" && process.env && process.env[cfg.max_between_lines_env || "IQDASHLEAD_OFF"])) ? cfg.max_between_lines : 0;
		let lines = 0;
		const isBlank = (x) => x.type === "black" && !String(x.text ?? "").trim();
		// the walk must have stopped AT a heading (blank lines aside)
		let j = bundle.endIndex;
		while (j < items.length && isBlank(items[j])) j++;
		const head = items[j];
		if (!head || head.consumedBy !== undefined || head.type !== "tag") return;
		const hp = head.parse?.primary;
		if (!hp || !headTags.has(String(hp.tag ?? "").toLowerCase())) return;
		// look ahead: prose / [body] / [list] / instruction spans, then a TABLE — nothing else
		let k = j + 1, between = 0, tIdx = -1;
		const instr = [];
		for (; k < items.length; k++) {
			const x = items[k];
			if (x.consumedBy !== undefined) break;
			if (isBlank(x)) continue;
			if (x.type === "table") { tIdx = k; break; }
			// plain lines (a diagram's labels typed before its table) count apart from tags, up to max_between_lines (a widget
			// with no owner and no activity number only: an owned or numbered box's lead already holds its own prose)
			// (heading_table_owner.max_between_lines; env IQDASHLEAD_OFF)
			if ((x.type === "black" || x.type === "assettodo") && _lineCap > maxBetween) { if (++lines > _lineCap) break; continue; }
			if (++between > maxBetween) break;
			if (x.type === "black" || x.type === "assettodo") continue;
			if (x.type !== "tag") break;
			const p = x.parse?.primary;
			if (!p) { if (x.parse?.class === "instruction" || x.parse?.instructionFragment) instr.push(x); continue; }
			if (p.directive === "ELEMENT" && (betweenTags.has(String(p.tag ?? "").toLowerCase()) || betweenMedia.has(String(p.tag ?? "").toLowerCase()))) continue;
			break;
		}
		// THE OWNED HEADING-LED BUNDLE WITH NO TABLE (data owned_bundles.no_table; env NOTABLEOWNED_OFF):
		// the quiz written as paragraphs after the heading (`[Activity 1A] [Dropdown Quiz]` + `[H3]` + `[body]` + the
		// questions as lines — WJFUN307, ENGJ403, ENFUN03). The owned half above takes the heading + prose only when a
		// table follows; without one the box would stand EMPTY and the section free after it, where the gold's
		// same-numbered box mostly holds it. The heading becomes the first lead item and the member
		// walk RESUMES right after it — the standard capture with its own terminators takes the section as members.
		// Owned bundles only — a real owner, or the embedded form whose invocation carries the id
		// (`[Activity 1A] [Dropdown Quiz]`, whose box already exists); the unowned no-table shape is
		// usually free in the gold and stays free.
		let ntMode = false;
		if (tIdx < 0) {
			const nt = ocOn && (owned || bundle.activityId != null) ? oc.no_table : null;
			if (!nt || nt.enabled === false) return;
			if (typeof process !== "undefined" && process.env && process.env[nt.env || "NOTABLEOWNED_OFF"]) return;
			ntMode = true; tIdx = j + 1; instr.length = 0;
			// AN UPLOAD AREA HAS NO CONTENT OF ITS OWN BUT ITS BUTTON: the paragraphs under the activity's heading are the activity's
			// text, so they join its lead; taken as the area's members they were lost when the writer's own button stood further
			// down and the area built nothing (no_table.upload_prose; env DBXPROSE_OFF)
			const up = nt.upload_prose;
			if (up && up.enabled !== false && bundle.type === "dropDown" && !(typeof process !== "undefined" && process.env && process.env[up.env || "DBXPROSE_OFF"])
				&& new RegExp(up.opener_pattern, "i").test(String(inv?.text ?? "")) && !new RegExp(up.not_pattern, "i").test(String(inv?.text ?? ""))) {
				const ok = (x) => x && x.consumedBy === undefined && (x.type === "black"
					|| (x.type === "tag" && (up.prose_tags ?? ["body", "list"]).includes(x.parse?.primary?.tag)));
				while (ok(items[tIdx])) tIdx++;
			}
		}
		// the owner form: a synthetic bare owner (the `_aliasElementOwner` shape), the heading + prose as the lead,
		// instruction spans as the bundle's instructions, the walk resumed at the table
		if (!owned) bundle.activityOwner = { type: "tag", parse: { tags: [], numbers: [], primary: null }, blackAfter: "", _headTableOwner: true };
		// the heading goes FIRST so it is the box's <h3> under the lead loop's first-line-is-the-title rule; an owned
		// bundle's existing lead (the aliased element, a prose line) follows it, then the prose after the heading
		const post = items.slice(j, tIdx).filter((x) => !instr.includes(x));
		bundle.activityLeadItems = [post[0], ...(owned ? (bundle.activityLeadItems ?? []) : []), ...post.slice(1)];
		bundle._headTableOwner = true;
		for (const x of instr) this.#collectMember(bundle, x, run);
		// reached past plain lines (max_between_lines): the widget's data is the table, and the capture stops there
		bundle.endIndex = this.#swallowMembers(bundle, lines > 0 ? items.slice(0, tIdx + 1) : items, tIdx, headingTerminates, absolute, run, normaliser);
		if (run && typeof run.AddNote === "function") {
			run.AddNote("info", "InteractiveScanner",
				`[${String(inv?.text ?? "").trim()}] — the heading "${String(head.blackAfter ?? normaliser?.RenderText?.(head.text) ?? "").trim().slice(0, 60)}" and ${ntMode ? "the section after it are" : "its table are"} the widget's own (heading_table_owner${ntMode ? ", no_table" : ""}).`);
		}
	};

	/**
	 * TRAILING MEDIA. Trim trailing [video]/[audio] members (the writer's
	 * post-widget media) back out of a just-closed bundle so they render as their
	 * OWN standalone elements via the normal converter path.
	 *
	 * WHY: writers often drop an explainer [video] AFTER an interactive's content
	 * (OSBY301: a YouTube video after the last accordion panel). The boundary scan
	 * swallows it as a member, but the finished HTML places it in its own row. So
	 * we pop any trailing media tags off the bundle and shrink the consumed range;
	 * the scanner then resumes AT that item (i = endIndex - 1; i++) and it converts
	 * normally, in document order, right after the widget.
	 *
	 * Data-driven: the tag list is BoundaryBank._meta.member_rule.trailing_media_extract.
	 *
	 * @param {Object} bundle    - the bundle whose members were just collected
	 * @param {number} endIndex  - the bundle's current end index (exclusive)
	 * @returns {number} the (possibly reduced) end index
	 */
	static #trimTrailingMedia(bundle, endIndex, items = null) {
		return this.#trimTrailingMediaRun(bundle, this.#trimNextBubblePicture(bundle, endIndex, items), items);
	}

	/**
	 * THE NEXT BUBBLE'S PICTURE: «[Image] <words> <link> [speech bubble] <text>» typed on one line straight after a widget. The widget's
	 * capture ends at the bubble and had taken the picture before it; the picture is the bubble's, so it is given back with its notes.
	 * Data member_rule.next_bubble_picture; env BUBBLEPICBACK_OFF.
	 * @returns {number} the (possibly reduced) end index
	 */
	static #trimNextBubblePicture(bundle, endIndex, items) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.next_bubble_picture, next = items?.[endIndex], M = bundle.memberItems ?? [];
		if (!cfg || cfg.enabled === false || (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "BUBBLEPICBACK_OFF"])) return endIndex;
		if (!next?.block || next.type !== "tag" || !cfg.bubble_tags.includes(next.parse?.primary?.tag) || cfg.bubble_tags.includes(items[bundle.startIndex]?.parse?.primary?.tag)) return endIndex;
		let k = M.length, pictures = 0;
		while (k > 0 && M[k - 1]?.block === next.block && M[k - 1] === items[endIndex - (M.length - k) - 1]) {
			const m = M[k - 1], tag = m.type === "tag" ? m.parse?.primary?.tag : null;
			if (tag === cfg.image_tag) pictures++;
			else if (m.type !== "tag" || tag) return endIndex;
			k--;
		}
		if (pictures !== 1 || k < 1) return endIndex;
		const held = bundle._postTableResume;   // the bubble stands after the activity: giving its picture back never holds the box open
		this.ReleasePageSection(bundle, M.slice(k), null);
		bundle._postTableResume = held;
		return endIndex - (M.length - k);
	}

	/**
	 * THE LESSON GOES ON AFTER THE WIDGET'S DATA: gives back the end stretch of a capture that is the page's next section — it opens
	 * with a [Body] line or a heading, holds a bulleted list or a heading, and nothing in it is a table, a face, a panel or a widget.
	 * Data member_rule.page_section_resumes; env PAGESECTION_OFF.
	 * @returns {number} the (possibly reduced) end index
	 */
	static #trimPageSection(bundle, endIndex, items, run) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.page_section_resumes;
		if (!cfg || cfg.enabled === false || (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "PAGESECTION_OFF"])) return endIndex;
		const types = [bundle.type, ...(bundle.extraTypes ?? [])], M = bundle.memberItems ?? [];
		const blank = (m) => m?.type === "black" && !String(m.text ?? "").trim();
		if (this.#markAfterAnswers(bundle, cfg)) return endIndex;
		if (!types.every((t) => cfg.list_types.includes(t))) { this.#markPageBody(bundle, cfg, types, items.slice(endIndex, endIndex + 6).find((x) => !blank(x))); return endIndex; }
		const bare = (s) => String(s ?? "").replace(/[*_]+/g, "").trim(), nWords = (s) => bare(s).split(/\s+/).filter(Boolean).length;
		const bullet = new RegExp(cfg.bullet_pattern, "u"), data = new RegExp(cfg.data_line_pattern, "iu"), panel = new RegExp(cfg.panel_name_pattern, "i");
		const body = new Set(cfg.body_tags), head = new Set(cfg.heading_tags), free = new Set(cfg.free_tags);
		const beside = new Set(cfg.beside_tags), strict = types.some((t) => (cfg.strict_types ?? []).includes(t)), bracket = new RegExp(cfg.strict_data_pattern, "u");
		let cut = -1, list = false, heading = false, cutList = false, cutHead = false, notes = 0;
		// the next heading after a widget that is not built (page_section_resumes.heading_hand_off; env HEADHANDOFF_OFF)
		const _hho = cfg.heading_hand_off, hho = _hho && _hho.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[_hho.env || "HEADHANDOFF_OFF"]) ? _hho : null;
		let cutFace = false;
		for (let k = M.length - 1; k > 0; k--) {
			const m = M[k];
			if (m !== items[endIndex - (M.length - k)]) break;   // only members that stand together at the capture's end
			if (blank(m)) continue;
			if (m.type === "black") {
				if (data.test(String(m.text ?? "")) || (strict && (bracket.test(String(m.text ?? "")) || /\u{1f534}/u.test(String(m.block?.text ?? ""))))) break;
				if (bullet.test(String(m.text ?? ""))) list = true;
				continue;
			}
			const tags = m.type === "tag" ? (m.parse?.tags ?? []) : [], tag = m.parse?.primary?.tag;
			if (m.type === "tag" && types.some((t) => (cfg.panel_types ?? []).includes(t)) && new RegExp(cfg.panel_stop_note ?? "$^", "i").test(String(m.text ?? ""))) break;
			// a writer's red note, with the words of its line after it
			if (m.type === "tag" && !tag && !tags.length && (!strict || (hho && new RegExp(hho.picture_note_pattern, "i").test(String(m.text ?? "").trim()))) && ++notes <= (cfg.notes_max ?? 0)) continue;
			if (!tag || (tags.length !== 1 && (strict || !free.has(tag) || !tags.every((t) => free.has(t.tag) || beside.has(t.tag))))) break;
			const isHead = head.has(tag), isBody = body.has(tag);
			if (!isHead && !isBody && !free.has(tag)) break;
			if (isHead && panel.test(String(m.blackAfter ?? ""))) break;
			if (isHead && bare(m.blackAfter)) heading = true;
			// a [Body] tag that stands alone on its line takes the plain line after it (body_only.next_line; env PAGEBODY_OFF)
			const own = isBody ? this.#bodyWords(M, k, cfg) : "";
			if ((isBody && nWords(own) >= cfg.min_words && !data.test(own)) || (isHead && bare(m.blackAfter))) {
				let b = k - 1;
				while (b > 0 && blank(M[b])) b--;
				const p = M[b], d = p?.type === "tag" ? p.parse?.primary?.directive : null;
				// straight after a widget, a face or a panel tag the line is that part's own text
				const face = p?.type === "tag" && (d === "INTERACTIVE" || d === "SUBTAG" || d === "CONTAINER_OPEN");
				if (face && !(hho && cut < 0 && isHead && d === "SUBTAG" && nWords(p.blackAfter) >= hho.after_face_min_words)) continue;
				cut = k; cutList = list; cutHead = heading; cutFace = face;
			}
		}
		const byHead = cut > 0 && !!hho && cutHead && (cutFace || types.every((t) => cfg.heading_types.includes(t) || hho.types.includes(t)));
		if (cut < 0 || !(cutList || byHead || (cutHead && types.every((t) => cfg.heading_types.includes(t))))) { this.#markPageBody(bundle, cfg, types, items.slice(endIndex, endIndex + 6).find((x) => !blank(x))); return endIndex; }
		// the section's own heading goes with its words (HES1002 «[H3] Tips for good communication», ANZH304 «[H3] Proclamation of Sovereignty»)
		{
			let b = cut - 1;
			while (b > 0 && blank(M[b])) b--;
			if (b > 0 && body.has(M[cut].parse?.primary?.tag) && M[b]?.type === "tag" && (M[b].parse?.tags ?? []).length === 1 && head.has(M[b].parse?.primary?.tag) && bare(M[b].blackAfter) && !panel.test(String(M[b].blackAfter))) cut = b;
			// a title that cannot go with its words keeps them («[Activity Heading H3] 4C …» is a panel's name)
			else if (b > 0 && body.has(M[cut].parse?.primary?.tag) && M[b]?.type === "tag" && /\bh[1-6]\b/i.test(String(M[b].text ?? "")) && bare(M[b].blackAfter)) return endIndex;
		}
		const kept = M.slice(0, cut), text = (m) => (m.type === "table" ? "x".repeat(200) : m.type === "black" ? m.text : m.blackAfter);
		if (kept.reduce((n, m) => n + bare(text(m)).replace(/[^\p{L}\p{N}]/gu, "").length, 0) < cfg.min_kept_chars) return endIndex;
		if (types.some((t) => (cfg.panel_types ?? []).includes(t)) || (byHead && (cutFace || !cutList && !types.every((t) => cfg.heading_types.includes(t))))) { bundle._pageSection = M.slice(cut); return endIndex; }
		this.ReleasePageSection(bundle, M.slice(cut), run);
		return endIndex - (M.length - cut);
	}

	/** What follows a quiz's own answers button is the page's when the quiz is not built (page_section_resumes.answers_button; env ANSWERSBTN_OFF). */
	static #markAfterAnswers(bundle, cfg) {
		const c = cfg.answers_button, M = bundle.memberItems ?? [];
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "ANSWERSBTN_OFF"])) return false;
		const btn = new RegExp(c.button_pattern, "i"), data = new RegExp(cfg.data_line_pattern, "iu"), bare = (s) => String(s ?? "").replace(/[*_]+/g, "").trim();
		const blank = (m) => m?.type === "black" && !bare(m.text), tagOf = (m) => (m?.type === "tag" && (m.parse?.tags ?? []).length === 1 ? m.parse?.primary?.tag : null);
		let at = -1;
		M.forEach((m, i) => { if (tagOf(m) === "button" && btn.test(`${m.text ?? ""} ${m.blackAfter ?? ""}`)) at = i; });
		let k = at + 1;
		while (k < M.length && blank(M[k])) k++;
		if (at < 1 || k >= M.length || !c.start_tags.includes(tagOf(M[k])) || this.#bodyWords(M, k, cfg).split(/\s+/).filter(Boolean).length < cfg.min_words) return false;
		if (M.slice(k).some((m) => (m?.type === "black" ? data.test(bare(m.text)) || /\u{1f534}/u.test(String(m.block?.text ?? "")) : !c.tags.includes(tagOf(m)) || data.test(bare(m.blackAfter))))) return false;
		bundle._pageSection = M.slice(k);
		return true;
	}

	/** The words of the [Body] member at k: its own, or the plain line after it when the tag stands alone on its line. */
	static #bodyWords(M, k, cfg) {
		const own = String(M[k]?.blackAfter ?? ""), bo = cfg.body_only;
		if (own.replace(/[*_]+/g, "").trim() || !bo || bo.enabled === false || bo.next_line === false
			|| (typeof process !== "undefined" && process.env && process.env[bo.env ?? "PAGEBODY_OFF"])) return own;
		let n = k + 1;
		while (n < M.length && M[n]?.type === "black" && !String(M[n].text ?? "").trim()) n++;
		return M[n]?.type === "black" && !M[n].block?.list ? String(M[n].text ?? "") : own;
	}

	/**
	 * Marks a capture's last [Body] paragraph, with the plain paragraphs after it, as the page's own text should the widget not be
	 * built (the hand-off gives it back). Data member_rule.page_section_resumes.body_only; env PAGEBODY_OFF.
	 */
	static #markPageBody(bundle, cfg, types, next) {
		const bo = cfg.body_only, M = bundle.memberItems ?? [];
		if (!bo || bo.enabled === false || (typeof process !== "undefined" && process.env && process.env[bo.env ?? "PAGEBODY_OFF"])) return;
		if (!types.every((t) => bo.types.includes(t))) return;
		const stop = new RegExp(bo.stop_pattern, "i"), data = new RegExp(cfg.data_line_pattern, "iu"), bracket = new RegExp(cfg.strict_data_pattern, "u");
		const bare = (s) => String(s ?? "").replace(/[*_]+/g, "").trim();
		for (let k = M.length - 1; k > 0; k--) {
			const m = M[k], black = m?.type === "black", t = bare(black ? m.text : m?.blackAfter);
			if (black && !t) continue;
			if (stop.test(t) || data.test(t) || bracket.test(t) || m.block?.list || /\u{1f534}/u.test(black ? String(m.block?.text ?? "") : "")) return;
			if (black) continue;
			// a picture or video of the page's text, after its words
			if (m.type === "tag" && (m.parse?.tags ?? []).length === 1 && (bo.media_tags ?? []).includes(m.parse?.primary?.tag)) continue;
			if (m.type !== "tag" || (m.parse?.tags ?? []).length !== 1 || !cfg.body_tags.includes(m.parse?.primary?.tag)
				|| bare(this.#bodyWords(M, k, cfg)).split(/\s+/).length < cfg.min_words) return;
			let b = k - 1;
			while (b > 0 && M[b]?.type === "black" && !bare(M[b].text)) b--;
			const p = M[b];
			if (!p || p.type === "tag" && ["INTERACTIVE", "SUBTAG", "CONTAINER_OPEN"].includes(p.parse?.primary?.directive)) return;
			// a widget that hides its words («[Hint button] Need help?», a pop-up, a picture to click): straight after its label, its picture or its
			// heading, the paragraph is what it shows when clicked (body_only.reveal_types)
			if (types.some((t) => (bo.reveal_types ?? []).includes(t)) && p.type !== "table") {
				// past the red notes between the label and its words («[Audio recording of the scenario please]», HES1006)
				let q = b;
				const note = (x) => x?.type === "tag" && !bare(x.blackAfter);
				while (q > 0 && (note(M[q]) || (M[q]?.type === "black" && !bare(M[q].text)))) q--;
				if (q < b && M[q]?.type === "tag" && (M[q].parse?.tags ?? []).some((x) => ["INTERACTIVE", "SUBTAG"].includes(x.directive)) && bare(M[q].blackAfter)) return;
				// a pop-up with no words of its own before them shows these
				if (types.includes("modal") && !M.slice(0, k).some((x) => x.type === "table" || bare(x.type === "black" ? x.text : x.blackAfter))) return;
				const pt = p.type === "tag" ? p.parse?.primary?.tag : "", w = bare(p.type === "black" ? p.text : p.blackAfter), n = w.split(/\s+/).filter(Boolean).length;
				let a = b - 1;
				while (a > 0 && M[a]?.type === "black" && !bare(M[a].text)) a--;
				// a heading after the widget's own end tag, an address, a video or a red note is no label of it
				const ended = cfg.heading_tags.includes(pt) && (M[a]?.parse?.primary?.directive === "CONTAINER_CLOSE" || /\b(?:end|close)\b/i.test(String(M[a]?.type === "tag" ? M[a].text : "")));
				if (pt === "image" || (n > 0 && n < bo.reveal_min_words && !ended && !/https?:/.test(w) && !["video", "audio"].includes(pt))) return;
			}
			// the box keeps content of its own before the stretch: with none, the paragraph is the activity's opening text
			if (!M.slice(0, k).some((x) => (x.type === "black" ? bare(x.text) : x.type === "table" || x.parse?.primary?.directive !== "INTERACTIVE"))) return;
			// its own heading goes with it («[H3] Proclamation of Sovereignty [Body] By May 1840, Hobson …», ANZH304, HES1002)
			const headed = p.type === "tag" && (p.parse?.tags ?? []).length === 1 && cfg.heading_tags.includes(p.parse?.primary?.tag) && bare(p.blackAfter) && !types.some((t) => (bo.reveal_types ?? []).includes(t));
			bundle._pageBody = M.slice(headed ? b : k);
			// more of the lesson's text straight after it: the stretch stands with that text, outside the activity's box
			bundle._pageBodyFlowsOn = !!next && next.consumedBy === undefined && ((next.type === "black" && bare(next.text).split(/\s+/).length >= cfg.min_words)
				|| (next.type === "tag" && (cfg.body_tags.includes(next.parse?.primary?.tag) || (next.block && next.block === M[M.length - 1].block))));
			return;
		}
	}

	/**
	 * Takes the lesson's next section out of a capture (see #trimPageSection): its members, and what they had added to the capture's
	 * own lists, are the page's again; an activity's box stays open for them.
	 */
	static ReleasePageSection(bundle, section, run) {
		const gone = new Set(section), bare = (s) => String(s ?? "").replace(/[*_]+/g, "").trim();
		for (const m of gone) m.consumedBy = undefined;
		run?.AddNote?.("info", "InteractiveScanner", `${bundle.type}: the capture ends before the lesson's next section «${bare(section[0].blackAfter).slice(0, 60)}»`);
		bundle.memberItems = bundle.memberItems.filter((m) => !gone.has(m));
		// what the stretch had added to the capture's own lists goes back with it
		const said = [...gone].map((m) => `${m.text ?? ""} ${m.blackAfter ?? ""} ${(m.block?.links ?? []).map((l) => l.target).join(" ")}`).join("\n");
		const goneNotes = new Set([...gone].filter((m) => m.type === "tag" && !m.parse?.primary).map((m) => String(m.text ?? "").replace(/\s+/g, " ").trim()));
		if (Array.isArray(bundle.media)) bundle.media = bundle.media.filter((x) => !(x?.target && said.includes(x.target)));
		if (Array.isArray(bundle.instructions)) bundle.instructions = bundle.instructions.filter((x) => !goneNotes.has(x));
		if (bundle.activityOwner && !bundle._pageBodyFlowsOn) bundle._postTableResume = true;
	}

	static #trimTrailingMediaRun(bundle, endIndex, items = null) {
		const mr = DataService.Data.BoundaryBank?._meta?.member_rule ?? {};
		if (bundle.keepTrailingMedia) return endIndex;
		// a video typed right before the writer's own «[End accordion structure]» is the last panel's content
		// (member_rule.trailing_media_before_closer; env BUBNEXTTAG_OFF)
		const tbc = mr.trailing_media_before_closer;
		if (tbc && tbc.enabled !== false && (tbc.types ?? []).includes(bundle.type)
			&& !(typeof process !== "undefined" && process.env && process.env[tbc.env ?? "BUBNEXTTAG_OFF"])
			&& (tbc.media_tags ?? ["video"]).includes(bundle.memberItems[bundle.memberItems.length - 1]?.parse?.primary?.tag)
			&& (tbc.closer_tags ?? []).includes(items?.[endIndex]?.parse?.primary?.tag)) return endIndex;
		// SLIDESHOW widgets (carousel/rotateBanner) are EXEMPT: a trailing [video]/[audio]
		// is the last SLIDE, not post-widget media — trimming it would drop a slide and
		// duplicate it as a standalone element after the widget. (member_rule.trailing_media_extract_exempt_types)
		if ((mr.trailing_media_extract_exempt_types ?? []).includes(bundle.type)) return endIndex;
		// The MODAL keeps its trailing media WHEN IT CAN BUILD: a [video] directly after
		// "[modal] <label>" IS the pop-out's content by the widget's own semantics (the
		// label+video dialect, and the golds render the label and video as ONE unit —
		// ENFUN09's h5+video, MXDB302's h4+video, MXFU301's TKmodal). Popping it would empty
		// those bundles into one-marker hand-off boxes with their content stranded outside.
		// LABEL-FENCED (#modalTrailKeep): the keep fires ONLY when the invocation's own tail is
		// a plausible trigger label, because a label-less bundle DECLINES at the builder and a
		// declined bundle turns its kept media into dump text (ENGJ101 would lose a rendered
		// embed, PES1008's video become a note line, OSBY201 lose its two external-video
		// buttons, MXEO301 an audio player). Separate key + toggle so the OSBY301
		// post-accordion semantics of the general rule are untouched. Data
		// member_rule.trailing_media_keep_types; env MODTRAILMEDIA_OFF.
		if ((mr.trailing_media_keep_types ?? []).includes(bundle.type)
			&& !(typeof process !== "undefined" && process.env && process.env.MODTRAILMEDIA_OFF)
			&& this.#modalTrailKeep(bundle)) return endIndex;
		const extract = mr.trailing_media_extract ?? [];
		if (!extract.length) return endIndex;
		// THE WORD-BUILDING DRAG keeps its trailing audio: «[drop and drag] …» + «[audio] [LINK] snail, paint, trail, …» — the
		// audio line carries the words the learner hears and builds, so it is the widget's own content, not media after it
		// (the same word-list reading as the builder's). Data EmitTemplates.interactive_builders.wordDrag.word_list
		// .keep_trailing_audio; env WORDDRAG_OFF.
		{
			const wdl = DataService.Data.EmitTemplates?.interactive_builders?.wordDrag?.word_list;
			const last = bundle.memberItems[bundle.memberItems.length - 1];
			if (wdl && wdl.enabled !== false && wdl.keep_trailing_audio === true && wdl.invocation_pattern
				&& !(typeof process !== "undefined" && process.env && process.env[wdl.env || "WORDDRAG_OFF"])
				&& (wdl.types ?? ["wordDrag", "dragAndDrop"]).includes(bundle.type)
				&& last?.type === "tag" && last.parse?.primary?.tag === "audio") {
				const invRe = new RegExp(wdl.invocation_pattern, "i");
				const invoked = bundle.memberItems.some((m) => m?.type === "tag" && m.parse?.primary?.directive === "INTERACTIVE"
					&& invRe.test(String(m.text ?? "")));
				const own = String(last.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/^\s*(?:\[[^\]]*\]\s*)+/, "");
				const after = String(last.blackAfter ?? "");
				const words = own.trim() && after.trim() ? null : InteractiveBuilder.WordDragWords(own.trim() ? own : after, wdl);
				if (invoked && words && !InteractiveBuilder.WordDragTilesNamed(bundle, wdl)) return endIndex;
			}
		}
		// The last memberItem always lines up with items[endIndex-1] (members are
		// swallowed in document order), so each pop shrinks the range by one item.
		while (bundle.memberItems.length) {
			const last = bundle.memberItems[bundle.memberItems.length - 1];
			if (last.type !== "tag") break;
			if (!extract.includes(last.parse?.primary?.tag)) break;
			bundle.memberItems.pop();
			endIndex -= 1;
		}
		return endIndex;
	};

	/**
	 * BACKWARD LEAD-PAIR ABSORB.
	 *
	 * The general idea: "detect a repeating pattern, then go back UP to recover the missed
	 * first pairing." Because a bundle is scanned FORWARD from the first interactive tag (see
	 * ScanPage above), a REPEATING (lead-in label, widget) series always loses its very first
	 * label — it sits ABOVE the tag, outside the forward scan (e.g. a series of speech bubbles
	 * each introduced by a short lead-in like "…what we see:" would have its very first
	 * lead-in orphaned as ordinary body text, while its later siblings "…feel:"/"…think:" get
	 * correctly captured as part of the widget).
	 *
	 * After #swallowMembers has run, collapse the captured members into a per-source-block
	 * token string (W=interactive tag, L=standalone black label, O=table). ONLY on a STRICT
	 * clean widget-first alternation (^W(LW)+$: two or more widgets, exactly one label per
	 * interior widget, no runs of multiple labels, no tables) do we extrapolate the pattern
	 * backward: walk up over UNCONSUMED black items whose label SIGNATURE equals the DOMINANT
	 * interior-label signature (i.e. they look "similarly structured" to the labels already
	 * captured) and are label-shaped (num/alpha/colon/bullet — never free prose or a URL),
	 * capped at exactly the number of MISSING labels and close to the interior labels' word
	 * count. Matched labels are prepended to memberItems and startIndex is moved back to
	 * include them (the caller's ownership-marking loop then consumes them along with
	 * everything else). Data member_rule.leading_pattern_absorb; env INTLEADPAIR_OFF.
	 * inline_only.
	 */
	static #absorbLeadingPattern(bundle, items, tagIdx) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.leading_pattern_absorb;
		if (!cfg || cfg.enabled === false) return;
		if (typeof process !== "undefined" && process.env && process.env.INTLEADPAIR_OFF) return;
		if (cfg.inline_only !== false && bundle.activityOwner) return;   // inline widgets only

		// collapse members -> per-role token string; noise/instruction fragments ride the widget block
		let toks = "";
		const labelTexts = [];
		for (const m of bundle.memberItems) {
			if (m.type === "tag" && m.parse?.primary?.directive === "INTERACTIVE") toks += "W";
			else if (m.type === "black") { toks += "L"; labelTexts.push(m.text ?? ""); }
			else if (m.type === "table") toks += "O";
		}
		if (!new RegExp(cfg.widget_first_alternation ?? "^W(LW)+$").test(toks)) return;

		// the DOMINANT interior-label signature must be a genuine lead-in shape ("similarly
		// structured") — else the labels are incidental and nothing above should be pulled in.
		const counts = {};
		for (const t of labelTexts) { const s = this.#labelSignature(t, cfg); counts[s] = (counts[s] || 0) + 1; }
		const domSig = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
		if (!(cfg.label_like ?? []).includes(domSig)) return;

		const wc = (t) => String(t ?? "").replace(/\*+/g, "").trim().split(/\s+/).filter(Boolean).length;
		const maxLbl = labelTexts.reduce((a, t) => Math.max(a, wc(t)), 0);
		const cap = Math.max(maxLbl + (cfg.max_above_words_over_labels ?? 2), cfg.min_above_words_cap ?? 12);
		const nW = (toks.match(/W/g) || []).length;
		const missing = nW - labelTexts.length;         // labels needed to balance the front (=1 here)
		if (missing < 1) return;

		// walk UP, absorbing contiguous UNCONSUMED black labels that MATCH the interior signature —
		// the recovered leading pairing(s). Stops at the first non-matching / consumed / non-black
		// item, so it can never cross into unrelated section content.
		let s = tagIdx - 1;
		const absorbed = [];
		while (s >= 0 && absorbed.length < missing) {
			const prev = items[s];
			if (!prev || prev.consumedBy !== undefined || prev.type !== "black") break;
			if (this.#labelSignature(prev.text, cfg) !== domSig) break;
			if (wc(prev.text) > cap) break;
			absorbed.unshift(prev);
			s--;
		}
		if (!absorbed.length) return;
		bundle.memberItems.unshift(...absorbed);
		bundle.startIndex = s + 1;
		for (const a of absorbed) this.#harvestMedia(bundle, a);
	};

	/**
	 * BACKWARD SAME-BLOCK AVATAR ABSORB.
	 *
	 * THE WRITER'S FORM (TEDC401/TEDC402/SSCI104): the avatar and its bubble are
	 * ONE Writers Template paragraph —
	 *     [Image] avatar Tina  smiling  <iStock title> [LINK: https://…gm2235638824-…]
	 *     [speech bubble] RHS  See how the table gives the details…
	 * The extractor splits that paragraph into separate red-span ITEMS, and the forward
	 * member walk starts AT the [speech bubble] invocation, so the [image] item sits just
	 * ABOVE it, outside the bundle. Left alone it would render as a loose standalone image
	 * (plus its "avatar Tina" caption) with the bubble text stranded in a hand-off box
	 * below; the finished page ships ONE `row speechBubble` containing both.
	 *
	 * THE DISCRIMINATOR IS THE SHARED SOURCE `block` — the "continuous sentence
	 * vs a paragraph later" rule. An [image] in a DIFFERENT paragraph is the writer's own
	 * separate element and is never touched, so this can only ever pull in an image the
	 * writer glued to the bubble itself.
	 *
	 * The human gold builds an avatar+bubble row for this same-block form; the other
	 * speechBubble shapes without a table (no media at all, non-iStock, iStock but not in
	 * the same block) are left untouched, because the gold does not reliably build them.
	 *
	 * CONSERVATIVE BY CONSTRUCTION — the absorb runs only for a bundle the builder's
	 * `no_table_image` branch can definitely finish: no table, no extra widget types, exactly
	 * one nameable iStock image (id pattern) and no video in media, a contiguous run of
	 * same-block items ending at the invocation that contains exactly ONE [image] tag and
	 * otherwise only the writer's descriptive instruction/noise spans. Anything else and the
	 * bundle is left exactly as it was — the image keeps rendering standalone and the widget
	 * keeps its honest hand-off box. Absorbed instruction spans are pushed to
	 * bundle.instructions so they still surface as red Writers Notes (never silently
	 * strip a documented instruction), just after the widget rather than before it.
	 *
	 * @param {object} bundle - the open speechBubble bundle
	 * @param {object[]} items - the page's item stream
	 * @param {number} tagIdx - index of the widget's invocation tag (the bundle's start)
	 */
	static #absorbSameBlockImage(bundle, items, tagIdx) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.same_block_image_absorb;
		if (!cfg || cfg.enabled === false) return;
		if (typeof process !== "undefined" && process.env && process.env.SBNOTBL_OFF) return;
		if (!(cfg.types ?? ["speechBubble"]).includes(bundle.type)) return;
		if ((bundle.tables ?? []).length || (bundle.extraTypes ?? []).length) return;

		// exactly ONE nameable iStock image already harvested from the block's links, no video
		const urls = (bundle.media ?? []).map((m) => String(m?.target ?? m?.text ?? ""));
		if (urls.some((u) => new RegExp(cfg.video_pattern ?? "youtu\\.?be|youtube\\.com|vimeo", "i").test(u))) return;
		const idRe = new RegExp(cfg.istock_id_pattern ?? "gm-?\\d{6,10}", "i");
		if (urls.filter((u) => idRe.test(u)).length !== 1) return;

		// SHARED PREDICATE — the members must be text the builder's no_table_image branch can
		// actually render. Consulted HERE, before anything is consumed, so the absorb can never
		// swallow an avatar the builder would then decline (which would trap the image inside a
		// hand-off box); one definition, so absorb and build cannot drift apart.
		const bTpl = DataService.Data.EmitTemplates?.interactive_builders?.speechBubble;
		if (!InteractiveBuilder.NoTableBubbleParagraphs(bundle.memberItems, null, bTpl?.no_table_image)) return;

		const blk = items[tagIdx]?.block;
		if (!blk) return;

		// walk UP over the CONTIGUOUS run of unconsumed items sharing that one source block
		const run = [];
		for (let s = tagIdx - 1; s >= 0; s--) {
			const prev = items[s];
			if (!prev || prev.consumedBy !== undefined || prev.block !== blk) break;
			run.unshift(prev);
			if (run.length > (cfg.max_absorb ?? 6)) return;      // an unexpectedly busy paragraph → bail
		}
		if (!run.length) return;

		// exactly one [image] tag; everything else must be the image's own descriptive
		// instruction/noise span (a structural tag means the paragraph carries a real
		// second element and the absorb would swallow it)
		const imgs = run.filter((it) => it.type === "tag" && it.parse?.primary?.tag === (cfg.image_tag ?? "image"));
		if (imgs.length !== 1) return;
		const ok = new Set(cfg.other_item_classes ?? ["instruction", "noise"]);
		for (const it of run) {
			if (it === imgs[0]) continue;
			if (it.type !== "tag" || it.parse?.primary || !ok.has(it.parse?.class)) return;
		}

		bundle.memberItems.unshift(...run);
		// THE OWNER START. An activity-owner lookback's `startIndex = activityIdx` must not be
		// overwritten with the image's own index: a bundle with BOTH an [Activity] owner and a
		// same-block avatar would leave the [Activity]/[H3]/[Body] lead items UNCONSUMED — the
		// main loop would render them once (an empty-ish activity box + a loose heading) and the
		// bundle-owned path AGAIN inside its box (flushLead), doubling the whole activity
		// (TEDC402's layout tables take exactly this shape). So startIndex only ever moves
		// BACKWARD, and a lead item the absorb turns into a MEMBER leaves the lead list (else the
		// avatar's own caption text would render inside the box as "<p>avatar Tina</p>" AND as
		// the bubble's picture).
		// Data member_rule.same_block_image_absorb.owner_start_fix; env SBOWNERFIX_OFF.
		const _ownerFix = (cfg.owner_start_fix ?? true)
			&& !(typeof process !== "undefined" && process.env && process.env.SBOWNERFIX_OFF);
		bundle.startIndex = _ownerFix ? Math.min(bundle.startIndex, tagIdx - run.length) : (tagIdx - run.length);
		if (_ownerFix && Array.isArray(bundle.activityLeadItems)) {
			bundle.activityLeadItems = bundle.activityLeadItems.filter((x) => !run.includes(x));
		}
		bundle.sameBlockImage = imgs[0];              // the builder's no_table_image branch keys on this
		for (const a of run) {
			this.#harvestMedia(bundle, a);
			// keep the writer's descriptive note visible (it renders after the widget)
			if (a !== imgs[0] && a.type === "tag" && (a.parse?.class === "instruction" || a.parse?.instructionFragment)) {
				bundle.instructions.push(String(a.text ?? "").replace(/\s+/g, " ").trim());
			}
		}
	};

	/**
	 * BACKWARD SAME-BLOCK LABEL ABSORB (#absorbSameBlockImage transposed to the modal).
	 *
	 * THE WRITER'S FORM (XGF9004-9.0, one paragraph per modal):
	 *     "Everyone gets the same size piece of cake, even though someone is hungrier.
	 *      [Pop-out] Fairness can depend on need. Sometimes equal isn't the same as fair."
	 * The black lead is the VISIBLE trigger label and the tag's trailing text is the
	 * pop-out. Because the walk starts AT the first tag, every later label is captured
	 * (each is the black item preceding the next tag) but the FIRST one is left outside
	 * the bundle — so the builder would either drop that label or decline the whole
	 * widget for want of a trigger.
	 *
	 * CONTAINMENT: the SAME source BLOCK only (the "continuous sentence vs a
	 * paragraph later" discriminator), a single BLACK item, label-sized, and only when the
	 * bundle's first member is the modal tag itself. A different block, a structural tag,
	 * an already-consumed item or a long paragraph all decline, so the absorb can never
	 * swallow a real preceding element. The item is left in place for the builder to read
	 * as a member; nothing is consumed that the builder cannot use, because a label it
	 * cannot place simply renders as the set's trigger text.
	 *
	 * Data member_rule.same_block_label_absorb; env MODALLEAD_OFF.
	 *
	 * @param {object} bundle - the bundle being assembled
	 * @param {object[]} items - the page's item stream
	 * @param {number} tagIdx - index of the opening invocation
	 */
	static #absorbSameBlockLabel(bundle, items, tagIdx) {
		const cfg = DataService.Data.BoundaryBank?._meta?.member_rule?.same_block_label_absorb;
		if (!cfg || cfg.enabled === false) return;
		if (typeof process !== "undefined" && process.env && process.env.MODALLEAD_OFF) return;
		if (!(cfg.types ?? ["modal"]).includes(bundle.type)) return;
		if ((bundle.tables ?? []).length) return;

		// the bundle must OPEN on the widget tag itself — otherwise the label is already in
		const first = bundle.memberItems?.[0];
		if (!first || first.type !== "tag" || first.parse?.primary?.tag !== (cfg.tag ?? "modal")) return;

		const blk = items[tagIdx]?.block;
		if (!blk) return;
		const prev = items[tagIdx - 1];
		if (!prev || prev.consumedBy !== undefined || prev.block !== blk) return;
		if (prev.type !== "black") return;

		const t = String(prev.text ?? "").replace(/\*+/g, "").trim();
		if (!t) return;
		// THE SHARED CAP (the same discipline as the avatar absorb: the scanner must not consume
		// something the builder would then decline, or the text is TRAPPED inside a hand-off box
		// that never builds). It reads the BUILDER's own gold-backed label cap, so absorb and
		// build cannot drift apart — XGF9004's scenario sentences, for example, are far too long
		// to be trigger labels.
		const bCap = DataService.Data.EmitTemplates?.interactive_builders?.modal?.modal_sets?.label_max_words;
		const cap = bCap ?? cfg.max_label_words ?? 9;
		if (t.split(/\s+/).length > cap) return;              // a whole sentence, not a label

		bundle.memberItems.unshift(prev);
		bundle.startIndex = tagIdx - 1;
	}

	/** The lead-in LABEL shape (data-driven, first match wins; else "prose"). */
	static #labelSignature(text, cfg) {
		const t = String(text ?? "").replace(/\*+/g, "").trim();
		if (!t) return "empty";
		for (const s of (cfg.label_signatures ?? [])) {
			if (new RegExp(s.re).test(t)) return s.name;
		}
		return "prose";
	};

	/**
	 * Picks the bank widget type for a canonical tag.
	 *
	 * HOW: lexicon tags map to one or more widget_types (e.g. carousel →
	 * [carousel, rotateBanner]). When there are several, the alias the
	 * writer actually used picks the variant: an alias sharing a word with
	 * a widget type's folded name wins (e.g. "rotating banner" → rotateBanner,
	 * "self check" → selfCheck). Otherwise the first listed type is used.
	 * Generic rule — no per-widget code.
	 *
	 * @returns {string} widget type key into the boundary bank
	 */
	static #widgetTypeFor(canonTag, alias, normaliser) {
		const resolved = this.#resolveWidgetType(canonTag, alias, normaliser);
		// VARIANT FOLDING: a VARIANT widget_type (rotateBanner/wordHighlighter) is the SAME main
		// widget as its parent — return the parent so the type flows to the parent's BUILDER /
		// manifest tier / boundary entry instead of being treated as a separate, un-built duplicate.
		// Data: BoundaryBank._meta.widget_type_taxonomy.variant_of; env VARFOLD_OFF.
		const tax = DataService.Data.BoundaryBank?._meta?.widget_type_taxonomy;
		if (tax?.variant_of && !(typeof process !== "undefined" && process.env && process.env.VARFOLD_OFF)) {
			return tax.variant_of[resolved] ?? resolved;
		}
		return resolved;
	};

	/**
	 * The UNFOLDED widget type from a canonical tag + the matched alias (the variant
	 * fold of #widgetTypeFor is NOT applied here). Lets a shared parent BUILDER branch on the
	 * sub-form the writer actually used — e.g. a [rolling/rotating/banner] tag folds to
	 * `carousel` for capture purposes, but the finished page builds a distinct rotateBanner
	 * STRIP layout for it, so the builder needs to know the opener was specifically the
	 * rotateBanner variant, not a generic carousel. Generic mechanism — no per-widget code.
	 *
	 * @returns {string} the pre-fold widget type key
	 */
	static #resolveWidgetType(canonTag, alias, normaliser) {
		const types = normaliser.GetWidgetTypes(canonTag);
		if (!types.length) return canonTag;              // e.g. "modal" (no bank type)
		if (types.length === 1) return types[0];
		let resolved = types[0];
		const aliasWords = new Set((alias ?? "").split(" "));
		for (const t of types) {
			// fold the camelCase type into words: rotateBanner → rotate banner
			const words = t.replace(/([A-Z])/g, " $1").toLowerCase().split(" ").filter(Boolean);
			if (words.some((w) => aliasWords.has(w))) { resolved = t; break; }
		}
		return resolved;
	};

	/**
	 * Weaves a hover/rollover/mouseover DEFINITION marker onto its nearest preceding word as
	 * the infoTrigger sentinel, for two shapes that the SINGLE-BRACKET inline trigger handling
	 * (see the "trigger"-keyed logic in ScanPage above) does NOT reach:
	 *   (A) COLON self-closed   "[hover: DEF]" / "[hover definition: DEF]" / "[rollover
	 *       definition: DEF]"   — the def is the payload after the FIRST colon, inside
	 *       the bracket. ("[Hover: …]" resolves to a plain [body] tag and SPLITS the paragraph;
	 *       "[hover definition: …]" resolves to an infoTrigger, but the "trigger"-keyed handling
	 *       elsewhere still DROPS the def via its own bare-marker guard.)
	 *   (C) MARKER-THEN-DEF      "[hover text] DEF"  — the bracket closes and the def
	 *       follows it inside the SAME red span (e.g. "**adjectives** [hover text] Describing
	 *       words. can make…").
	 * Returns true if it wove the definition in (the caller then `continue`s past the item);
	 * false leaves the item for normal handling. The U+E000…U+E001 sentinel +
	 * ContentConverter.#inlineMarkup machinery is the SAME mechanism the single-bracket inline
	 * trigger uses, so a bold anchor (**adjectives**) and a plain word (gestures) both build
	 * <span class="infoTrigger" info="DEF">anchor</span>.
	 *
	 * SAFETY: the head must start hover/rollover/mouseover (data head_pattern); a marker
	 * carrying "trigger" (skip_if_tag_keyword) is left to the single-bracket inline trigger
	 * handling instead; a marker that resolves to a NON-infoTrigger interactive widget
	 * (shapeHover, hover audio player…) is skipped; a marker with no recoverable def is left
	 * untouched (never a leaked literal). Data EmitTemplates.elements.hover_definition_inline;
	 * env HOVERDEF_OFF reverts.
	 */
	/**
	 * hover-weave HYGIENE: shared safety guards for BOTH sentinel-weave paths in this file (the
	 * single-bracket info_trigger_inline handling in ScanPage, and the hover_definition_inline
	 * handling just above). Without these guards, a small minority of weaves would anchor the
	 * sentinel onto the wrong host — e.g. gluing it onto a bare URL or media filename fragment
	 * (whose "word" is meaningless, like "png" or a random link ID) instead of a real word, or
	 * weaving in text that was actually a developer instruction rather than a genuine
	 * definition. Both guards only ever DECLINE a mis-weave (they never invent a new anchor out
	 * of nothing), so an already-correct weave is always left untouched. Data
	 * elements.hover_weave_hygiene; env HOVERHYG_OFF.
	 */
	static #hoverHygieneCfg() {
		const cfg = DataService.Data.EmitTemplates.elements?.hover_weave_hygiene;
		if (!cfg || cfg.enabled === false) return null;
		if (typeof process !== "undefined" && process.env && process.env.HOVERHYG_OFF) return null;
		return cfg;
	}

	/** A recovered hover DEF that reads as a writer INSTRUCTION is not a definition. */
	static #hoverDefIsInstruction(def) {
		const cfg = InteractiveScanner.#hoverHygieneCfg();
		if (!cfg || cfg.instruction_def_guard === false) return false;
		const re = new RegExp(cfg.instruction_cue_pattern
			?? "\\b(?:please|can you|could you|note to (?:dev|cs)\\b|dev team)\\b", "i");
		if (re.test(String(def ?? ""))) return true;
		// a yes / no question TO THE DEVELOPER («can the students hover over and the info is read aloud …?») is a note too
		// (data hover_weave_hygiene.developer_question; env HOVERDEVQ_OFF)
		const dq = cfg.developer_question;
		if (dq && dq.enabled !== false && dq.pattern
			&& !(typeof process !== "undefined" && process.env && process.env[dq.env || "HOVERDEVQ_OFF"])
			&& new RegExp(dq.pattern, "i").test(String(def ?? "").trim())) return true;
		return false;
	}

	/**
	 * THE HOVER'S ANCHOR IS THE WRITER'S HIGHLIGHTED PHRASE (data elements.info_trigger_anchor.highlight_phrase; env
	 * HOVERHLPHRASE_OFF). When the anchor host's text ends with one of its paragraph's highlighted phrases (block.marks, kind
	 * hl) of two to max_words words, typed plain (a bold / italic phrase is the bold-run rule's anchor already), it is wrapped in the
	 * U+E005 … U+E006 pair, which ListsAndRuns.inlineMarkup reads as the infoTrigger span's whole anchor (the sentinel is
	 * appended right after it). Leaves the host untouched otherwise.
	 * @param {Object} host - the item that takes the hover's sentinel
	 * @param {string} key - "text" or "blackAfter", the host field the sentinel is appended to
	 */
	static #markHighlightAnchor(host, key) {
		const cfg = DataService.Data.EmitTemplates.elements?.info_trigger_anchor?.highlight_phrase;
		if (!cfg || cfg.enabled === false) return;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "HOVERHLPHRASE_OFF"]) return;
		const marks = (host?.block?.marks ?? []).filter((m) => m && m.kind === "hl" && String(m.text ?? "").trim());
		if (!marks.length) return;
		const t = String(host[key] ?? "").replace(/\s+$/, "");
		const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		for (const m of marks) {
			const p = String(m.text).replace(/\s+/g, " ").trim();
			const n = p.split(" ").filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
			if (n < 2 || n > (cfg.max_words ?? 6)) continue;
			// a phrase the writer also bolded / italicised is already the anchor (the bold / italic run rule) — left to it
			const mm = new RegExp(`(?:^|(?<=[\\s(“"‘']))${esc(p).replace(/ /g, "\\s+")}$`, "u").exec(t);
			if (!mm) continue;
			host[key] = t.slice(0, mm.index) + String.fromCharCode(0xE005) + mm[0] + String.fromCharCode(0xE006);
			return;
		}
	}

	/** True when a host candidate's trailing text is a MEDIA REFERENCE — a bare URL (+ "]"/")"
	 *  residue) or a media filename ("Masons day in Percentages.png") — not prose. The URL/media
	 *  machinery reads straight through a sentinel glued to such text, and its last "word" ("png",
	 *  "qJIHqK") is never the hover anchor. Pattern lives in data (media_tail_pattern). */
	static #urlTailHost(text) {
		const cfg = InteractiveScanner.#hoverHygieneCfg();
		if (!cfg || cfg.url_host_skip === false) return false;
		const re = new RegExp(cfg.media_tail_pattern
			?? "(?:https?:\\/\\/[^\\s<>&\"]+|\\.(?:png|jpe?g|gif|svg|webp|pdf|docx?|pptx?|xlsx?))[\\s\\]\\)]*$", "i");
		return re.test(String(text ?? "").trim());
	}

	/**
	 * THE RED WORD WITH ITS OWN HOVER MEANING IS A WORD OF ITS SENTENCE: «… helps you organise your 🔴whakaaro [Hover trigger: thoughts]🔴
	 * and makes your writing clearer», «you can never 🔴erase🔴 🔴[hover – delete]🔴 what you post». The word, in one red run with the
	 * request or in the run before it, goes back to the black text it follows; the request then reads as one typed after black words.
	 * Data hover_definition_inline.split_bracket.red_word; env HOVERREDWORD_OFF.
	 */
	static #redWordBeforeHover(items, normaliser) {
		const c = DataService.Data.EmitTemplates.elements?.hover_definition_inline?.split_bracket?.red_word;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "HOVERREDWORD_OFF"])) return;
		const own = (m) => String(m?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim();
		const oneRe = new RegExp(c.one_run_pattern, "iu"), markRe = new RegExp(c.request_pattern, "iu"), wordRe = new RegExp(c.word_pattern, "u");
		const denyRe = new RegExp(c.deny_pattern, "iu"), beforeRe = new RegExp(c.before_pattern, "u"), afterRe = new RegExp(c.after_pattern, "u");
		for (let i = 1; i < items.length; i++) {
			const it = items[i];
			if (it?.type !== "tag") continue;
			const t = own(it), m = t.match(oneRe), lone = !m && wordRe.test(t) && !it.parse?.primary && !String(it.blackAfter ?? "").trim()
				&& items[i + 1]?.type === "tag" && items[i + 1].block === it.block && markRe.test(own(items[i + 1]));
			const word = m ? m[1].trim() : lone ? t : null;
			if (!word || !wordRe.test(word) || denyRe.test(word)) continue;
			if (!afterRe.test(String((m ? it : items[i + 1]).blackAfter ?? ""))) continue;
			const host = items[i - 1], key = host?.type === "black" ? "text" : "blackAfter", said = String(host?.[key] ?? "");
			if (!host || host.block === undefined || host.block !== it.block || !beforeRe.test(said) || InteractiveScanner.#urlTailHost(said)) continue;
			const mark = lone ? items[i + 1] : it, mm = (m ? m[2] : own(mark)).match(new RegExp(c.meaning_pattern, "iu")), def = mm?.[1]?.trim(), stop = mm?.[2] ?? "";
			host[key] = said.replace(/\s+$/, "") + " " + (/\s/.test(word) || def ? String.fromCharCode(0xE005) + word + String.fromCharCode(0xE006) : word);
			// the meaning is inside the request: the sentence is put whole here, wherever it stands (a panel, a quiz's lead)
			if (def && !InteractiveScanner.#hoverDefIsInstruction(def)) {
				const rest = stop + (stop ? " " : "") + String(mark.blackAfter ?? "").replace(/^\s+/, "");
				host[key] += String.fromCharCode(0xE000) + def.replace(/^\p{Ll}/u, (x) => x.toUpperCase()) + String.fromCharCode(0xE001) + (rest && !/^[.,;:!?)]/.test(rest) ? " " : "") + rest;
				if (mark.links?.length) host.links = [...(host.links ?? []), ...mark.links];
				items.splice(i, lone ? 2 : 1); i--;
				continue;
			}
			if (lone) { items.splice(i, 1); i--; continue; }
			it.text = ` ${m[2].trim()} `;
			it.parse = normaliser.Parse(it.text);
		}
	}

	/** A text without its hover meanings, which are not words the reader sees in the line (inside_box; env HOVERINSIDE_OFF). */
	static WithoutHoverMeanings(t) {
		return InteractiveScanner.#insideBoxCfg() ? String(t ?? "").replace(/\uE000[^\uE001]*\uE001/g, "") : String(t ?? "");
	}

	/** hover_definition_inline.inside_box, or null where it is off (env HOVERINSIDE_OFF). */
	static #insideBoxCfg() {
		const h = DataService.Data.EmitTemplates.elements?.hover_definition_inline, c = h?.inside_box;
		if (!c || c.enabled === false || h.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "HOVERINSIDE_OFF"])) return null;
		return c;
	}

	/** The nearest item before items[i] that carries words, when it stands in the same paragraph; else null. */
	static #sameParagraphBefore(items, i) {
		for (let h = i - 1; h >= 0; h--) {
			const t = String((items[h].type === "black" ? items[h].text : items[h].blackAfter) ?? "");
			if (!t.trim()) continue;
			return items[h].type !== "table" && items[h].block !== undefined && items[h].block === items[i].block && !InteractiveScanner.#urlTailHost(t) ? items[h] : null;
		}
		return null;
	}

	/** A hover request worded another way, rewritten to «[hover: meaning]» so the join below reads it (inside_box.forms). */
	static #hoverForms(items, i, normaliser) {
		const c = InteractiveScanner.#insideBoxCfg();
		if (!c) return;
		const forms = (c.forms ?? []).map((f) => ({ m: new RegExp(f.marker, "iu"), t: f.tail ? new RegExp(f.tail, "u") : null, stop: f.stop, own: f.own_line }));
		const it = items[i];
		if (it?.type !== "tag" || !/hover|roll\s*-?\s*over|translat|definition/i.test(String(it.text ?? ""))) return;
		const raw = String(it.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\s+/g, " ").trim();
		const after = String(it.blackAfter ?? ""), host0 = InteractiveScanner.#sameParagraphBefore(items, i);
		if (!raw.startsWith("[")) return;
		for (const f of forms) {
			const m = f.m.exec(raw), t = m && f.t ? f.t.exec(after) : null;
			if (!m || (f.t && !t) || (!host0 && !f.own)) continue;
			const def = (m.groups?.def ?? t?.groups?.def ?? "").trim(), word = m.groups?.word?.trim();
			if (!/\p{L}/u.test(def)) continue;
			it.text = ` [hover${word ? " on " + word : ""}: ${def}]${m.groups?.stop ?? f.stop ?? ""} `;
			if (t) it.blackAfter = t.groups.rest ?? "";
			if (f.own && !host0) it._ownLineHover = true;
			it.parse = normaliser.Parse(it.text);
			return;
		}
		if (c.plain_after && new RegExp(c.plain_marker, "iu").test(raw) && /\p{L}/u.test(after)) {
			const host = InteractiveScanner.#sameParagraphBefore(items, i), key = host?.type === "black" ? "text" : "blackAfter";
			// «• Eye contact – [hover] looking at …»: the words before the dash open the meaning
			const lab = host && new RegExp(c.label_before, "u").exec(String(host[key]));
			if (lab && !/\n/.test(after.trim())) {
				host[key] = String(host[key]).slice(0, lab.index) + lab[1];
				it.text = ` [hover on ${lab.groups.word}: ${after.trim()}] `; it.blackAfter = ""; it.parse = normaliser.Parse(it.text);
			} else if (host && new RegExp(c.plain_after, "u").test(host[key])) {
				host[key] = String(host[key]).replace(/\s+$/, "") + " " + after.trim();
				it.type = "black"; it.text = ""; it.blackAfter = "";
			}
		}
	}

	/** A phrase in another language, a bare trigger marker, then its meaning: the phrase is the hover word (info_trigger_inline.phrase_before; env TRIGPHRASE_OFF). */
	static #phraseTriggers(items) {
		const c = DataService.Data.EmitTemplates.elements?.info_trigger_inline?.phrase_before;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "TRIGPHRASE_OFF"])) return;
		const RED = /\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, marker = new RegExp(c.marker, "iu"), n = (s) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
		const IT0 = "\uE000", IT1 = "\uE001", HK0 = "\uE005", HK1 = "\uE006";
		// the text before the marker and the words after it, joined: null where the shape is another one
		const join = (host, after) => {
			const t = host.replace(/[\s\u3000]+$/u, ""), at = Math.max(t.lastIndexOf("\n"), t.lastIndexOf(IT1)) + 1, line = t.slice(at), m = after.replace(/^[\s\u3000]+/u, "");
			if (!line || !m || new RegExp(c.said_by, "u").test(line)) return null;
			let kind = null, a = 0, b = line.length, x;
			if ((x = new RegExp(c.script_phrase, "u").exec(line))) { kind = "script"; a = x.index + x.groups.lead.length; b = a + x.groups.word.length; }
			else if ((x = /(__|\*\*)([^_*\n]{2,60})\1$/u.exec(line))) kind = "marked";
			else if ((x = new RegExp(c.asked_phrase, "u").exec(line))) { kind = "phrase"; a = x.index; }
			else if ((x = new RegExp(c.whole_line, "u").exec(line)) && n(x.groups.word) <= c.max_words) { kind = "line"; a = x.index + x[0].length - x.groups.word.length; }
			if (!kind) return null;
			const word = kind === "marked" ? x[2] : line.slice(a, b), bold = kind === "marked" && x[1] === "**" ? "**" : "";
			let def = "", rest = "", y;
			if ((y = /^\[\s*([^\[\]\n]{1,40}?)\s*\]([\s\S]*)$/u.exec(m))) { def = y[1]; rest = y[2]; }
			else if (kind === "script") { y = new RegExp(c.script_meaning, "iu").exec(m); if (y) { def = y[0]; rest = m.slice(def.length); } }
			else {
				const own = Math.max(1, (word.match(/[.!?…]+(?=\s|$)/gu) ?? []).length), first = m.split("\n")[0];
				const s = [...first.matchAll(/[^.!?:…]+(?:[.!?…]+|(?=\s*:)|$)/gu)].slice(0, own);
				def = s.length ? first.slice(0, s[s.length - 1].index + s[s.length - 1][0].length) : ""; rest = m.slice(def.length);
			}
			def = def.trim();
			if (!/\p{L}/u.test(def) || new RegExp(c.not_meaning, "u").test(def) || n(def) > (kind === "script" ? c.max_script_meaning : 2 * n(word) + 1) || InteractiveScanner.#hoverDefIsInstruction(def)) return null;
			const lead = t.slice(0, at) + (kind === "marked" ? line.slice(0, x.index) : line.slice(0, a)), end = kind === "marked" ? "" : line.slice(b);
			return lead + bold + HK0 + word + HK1 + IT0 + def + IT1 + bold + end + (/^\s*[\p{L}\p{N}(¿¡–-]/u.test(rest) && !/^\n/.test(rest) ? " " + rest.trimStart() : rest.replace(/^[ \t]+(?=[.,:;!?)])/u, ""));
		};
		for (let i = 0; i < items.length; i++) {
			const it = items[i];
			if (it?.type === "table") {
				const rows = it.block?.rows ?? [], cut = /\u{1f534}\[RED TEXT\]\s*(\[[^\[\]]*trigger\s*\])\s*\[\/RED TEXT\]\u{1f534}/iu;
				const all = String(it.block?.text ?? "");
				if (!marker.test((/\[[^\[\]]*trigger\s*\]/iu.exec(all) ?? [""])[0]) || new RegExp(c.table_left, "iu").test(all.replace(RED, ""))) continue;
				let text = all, hit = false;
				rows.forEach((r, ri) => (r ?? []).forEach((cell, k) => {
					if (typeof cell !== "string") return;
					let j = cell.replace(/ \/ /g, "\n"), m;   // a cell's lines are typed « / »
					const was = j;
					while ((m = cut.exec(j)) && marker.test(m[1])) {
						const after = j.slice(m.index + m[0].length), nx = after.search(/[^\n]*\u{1f534}\[RED TEXT\]/u), x = join(j.slice(0, m.index), nx < 0 ? after : after.slice(0, nx));
						if (!x) return;
						j = x + (nx < 0 ? "" : after.slice(nx));
					}
					if (j === was) return;
					const lines = it.block.cellParas?.[ri];   // the cell's own paragraphs, kept beside its text
					if (Array.isArray(lines?.[k])) lines[k] = j.split("\n");
					j = j.replace(/\n/g, " / ");
					r[k] = j; hit = true;
					text = text.replace(cell, () => j);
				}));
				if (hit) it.block.text = text;
				continue;
			}
			if (it?.type !== "tag") continue;
			const raw = String(it.text ?? "").replace(RED, "").replace(/\s+/g, " ").trim(), m = /^(\[[^\[\]]*\])\s*([^\[\]]{0,40})$/u.exec(raw);
			if (!m || !marker.test(m[1]) || !String(it.blackAfter ?? "").trim()) continue;
			const host = InteractiveScanner.#sameParagraphBefore(items, i);
			if (!host || (host.type === "tag" && (c.not_after_tags ?? []).includes(host.parse?.primary?.tag))) continue;
			const key = host.type === "black" ? "text" : "blackAfter", j = join(String(host[key]), (m[2] ? m[2] + " " : "") + String(it.blackAfter).replace(/^\s+/, ""));
			if (!j) continue;
			host[key] = j; it.type = "black"; it.text = ""; it.blackAfter = "";
			it.block = { type: "paragraph", text: "" };   // its words stand with the phrase now, so the paragraph is whole again
		}
	}

	/** The join of a hover request into its sentence, for the members of the boxes (inside_box.types). */
	static #weaveInsideBoxes(items, bundles, normaliser) {
		const c = InteractiveScanner.#insideBoxCfg();
		if (!c) return;
		for (let i = 1; i < items.length; i++) {
			const it = items[i];
			if (it?.type !== "tag" || it.consumedBy === undefined || !(c.types ?? []).includes(bundles[it.consumedBy]?.type)) continue;
			// a trigger request typed in two halves round its meaning: «pierce ‹[Info hover trigger:› Humans can have … ‹]› the sky» (inside_box.split_trigger)
			const st = c.split_trigger, redOf = (x) => String(x?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim(), cl = items[i + 1];
			if (st?.enabled && !(typeof process !== "undefined" && process.env && process.env[st.env]) && new RegExp(st.marker, "i").test(redOf(it)) && /\p{L}/u.test(String(it.blackAfter ?? "")) && cl?.type === "tag" && cl.block === it.block && redOf(cl) === "]" && InteractiveScanner.#sameParagraphBefore(items, i)) {
				it.text = ` [hover: ${String(it.blackAfter).trim()}] `; it.blackAfter = cl.blackAfter ?? ""; it.parse = normaliser.Parse(it.text);
				cl.type = "black"; cl.text = ""; cl.blackAfter = "";
			}
			InteractiveScanner.#hoverForms(items, i, normaliser);
			const skip = c.skip?.[bundles[it.consumedBy].type];
			if (skip && new RegExp(skip, "i").test(String(it.text ?? ""))) continue;   // the box's own reading of this request stands
			if (it.type !== "tag" || !/hover|roll\s*-?\s*over|mouse/i.test(String(it.text ?? "")) || !(it._ownLineHover || InteractiveScanner.#sameParagraphBefore(items, i))) continue;
			const near = [it, items[i + 1], items[i + 2]].filter((x) => x && x.block === it.block);
			if (!/:\s*[^\]]*\p{L}[^\]]*\]/u.test(String(it.text ?? "")) && !near.some((x) => (x === it ? /\]/.test(String(x.text ?? "")) : true) && /\p{L}/u.test(String(x.blackAfter ?? "")))) continue;
			const was = near.map((x) => x.consumedBy);
			near.forEach((x, k) => {
				x.consumedBy = undefined;
				// a meaning typed in italics between the request's two halves is plain in the pop-up
				if (/^\s*\*[^*]+\*\s*$/.test(String(x.blackAfter ?? "")) && /^\W*\]/.test(String(near[k + 1]?.text ?? "").replace("[RED TEXT]", ""))) x.blackAfter = x.blackAfter.replace(/\*/g, "");
			});
			this.#weaveHoverDefinition(items, i, normaliser);
			near.forEach((x, k) => { x.consumedBy = was[k]; });
			// a request joined into its sentence is no member any more (its paragraph's links would be read a second time)
			const gone = new Set(near.filter((x) => x.type === "black" && !String(x.text ?? "").trim() && !String(x.blackAfter ?? "").trim()));
			const drop = (b) => {
				if (!b?.memberItems) return;
				const out = (x) => gone.has(x) || (x?.nestedBundle?.type === "infoTrigger" && (x.nestedBundle.memberItems ?? []).every((y) => gone.has(y)) && (gone.has(items[x.nestedBundle.startIndex]) || gone.has(x.nestedBundle.openerItems?.[0])));
				if (b.memberItems.some(out)) b.memberItems = b.memberItems.filter((x) => !out(x));
				for (const x of b.memberItems) if (x?.nestedBundle) drop(x.nestedBundle);
			};
			if (gone.size) drop(bundles[it.consumedBy]);
		}
	}

	static #weaveHoverDefinition(items, i, normaliser) {
		const it = items[i];
		if (!it || it.type !== "tag") return false;
		const cfg = DataService.Data.EmitTemplates.elements?.hover_definition_inline;
		if (!cfg || cfg.enabled === false) return false;
		if (typeof process !== "undefined" && process.env && process.env.HOVERDEF_OFF) return false;
		// TWO split/orphaned hover-bracket shapes the main colon/marker-then-def handling above
		// doesn't reach, both behind cfg.split_bracket + env HOVERSPLIT_OFF (independent of HOVERDEF_OFF):
		//   (A1) ORPHAN-LEAD-BRACKET — the marker's opening "[" was left in the preceding BLACK run,
		//        so the span begins "hover definition] DEF" (no leading "[") and head_pattern (^\[)
		//        fails. WT: "…specific areas or **regions** [🔴hover definition] a distinct…🔴". Restore
		//        the "[" (gated: head keyword at the very start + a "]" present) and strip the orphan
		//        "[" off the host so it never leaks as "regions [".
		//   (A2) DEF-IN-NEXT-ITEM — the marker carries NO usable def of its own (an UNCLOSED
		//        "[hover definition:" with no "]", OR a closed-but-empty "[hover definition]") and its
		//        blackAfter is empty; the def is the FOLLOWING red/black item ("DEF…]" + the paragraph
		//        continuation in ITS blackAfter). WT: "…topographies 🔴[hover definition:🔴 🔴the shape
		//        and features…🔴 on planet Earth…". Consume that item as the def. The def-in-BLACK form
		//        (no red def item) is NOT touched.
		const split = cfg.split_bracket;
		const splitOff = split && split.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.HOVERSPLIT_OFF);
		let rawMarker = String(it.text ?? "")
			.replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim();
		// The bare "[define: DEF]" head joins the weave (as in SCCH302-03 "boiling point"; "[hover
		// define:" already works because it starts with "hover"). cfg.define_heads.head_pattern is
		// the base alternation + "define"; the toggle swaps back to the base pattern. "definition"
		// is NOT added on this scanner side ([definition…] spans are widget-member SUBTAGS —
		// weaving them would break widget capture); the render-stitch already carries it.
		// Data flag: elements.hover_definition_inline.define_heads   Env toggle: DEFINEHEAD_OFF
		const _dh = cfg.define_heads;
		const _dhOn = _dh && _dh.enabled !== false && _dh.head_pattern
			&& !(typeof process !== "undefined" && process.env && process.env.DEFINEHEAD_OFF);
		const headStr = (_dhOn ? _dh.head_pattern : null)
			?? cfg.head_pattern ?? "^\\[\\s*(?:hover|rollover|mouseover)\\b";
		const headRe = new RegExp(headStr, "i");
		// (A1) restore an orphaned leading "[" before testing the head
		let leadOrphan = false;
		if (splitOff && split.lead_orphan !== false && !rawMarker.startsWith("[") && rawMarker.includes("]")
			&& new RegExp(headStr.replace("\\[\\s*", ""), "i").test(rawMarker)) {
			rawMarker = "[" + rawMarker; leadOrphan = true;
		}
		// (A3) ANCHOR-BEFORE-BRACKET. After DocxExtractor merges the writer's adjacent red runs,
		// the marker span can read "ANCHOR [hover…: DEF]" — the hovered WORD sits inside the span,
		// before the bracket, so head_pattern (^\[) fails and left unhandled it would leak as a
		// plain CS note instead of becoming a hover span. Lift the anchor out (it weaves onto the
		// host below); rawMarker becomes the "[hover…]" marker for the def recovery. Runs AFTER
		// (A1) so an orphaned-"[" form (which the
		// A1 block has already turned into a "[hover…" leader) is never mistaken for an anchor.
		let leadingAnchor = "";
		if (splitOff && split.leading_anchor !== false && !rawMarker.startsWith("[")
			&& !(typeof process !== "undefined" && process.env && process.env.HOVERANCHOR_OFF)) {
			const am = rawMarker.match(new RegExp(
				"^(.*?\\S)\\s*(\\[\\s*(?:hover|roll\\s*-?\\s*over|rollover|mouse\\s*-?\\s*over|mouseover)\\b[\\s\\S]*)$", "i"));
			if (am && /\p{L}/u.test(am[1])) { leadingAnchor = am[1].trim(); rawMarker = am[2].trim(); }
		}
		if (!headRe.test(rawMarker)) return false;
		// (A6) THE MARKER BEFORE ITS ANCHOR, THE DEFINITION IN PARENTHESES. A bare hover head
		// (no definition of its own) typed IN FRONT of the hovered words, the definition in parentheses right after them:
		//   black parentheses  `[Rollover Definition] features (Parts of the product.) are most important…` (TEFUN01),
		//                      `[Hover Trigger] **digits** (definition: Any of the symbols 0,1,2…)` (MXDI301)
		//   red parentheses    `In [Roll over definition] ancient Mesoamerica ( where countries like Mexico are today ), they
		//                      made balls…` (TEFUN03 — `(` and `)` are their own red spans around a black definition)
		// Left alone, the first would ship as a literal parenthesis and the second would split the sentence into three
		// paragraphs; the gold's span sits on those anchor words. The anchor (≤ max_anchor_words,
		// a leading `definition:` lead stripped from the definition) is woven with the definition into its own paragraph —
		// after the nearest preceding text of the SAME source paragraph, or as the item's own text when the marker opens it.
		// Runs before the `trigger` skip (so `[Hover Trigger]` joins); a marker that resolves to a real non-infoTrigger widget
		// is left alone. Data split_bracket.pre_anchor_paren; env HOVERPREANCHOR_OFF.
		const _pa6 = split?.pre_anchor_paren;
		if (_pa6 && _pa6.enabled !== false && splitOff
			&& !(typeof process !== "undefined" && process.env && process.env[_pa6.env ?? "HOVERPREANCHOR_OFF"])
			&& new RegExp(_pa6.bare_head_pattern ?? "^\\[\\s*(?:hover|roll\\s*-?\\s*over|rollover|mouse\\s*-?\\s*over|mouseover)(?:\\s+(?:definition|defn|def|trigger|text|info))*\\s*\\]\\s*$", "i").test(rawMarker)) {
			const prim6 = it.parse?.primary;
			const wt6 = (prim6 && prim6.directive === "INTERACTIVE" && normaliser) ? (normaliser.GetWidgetTypes(prim6.tag) ?? []) : [];
			let pre6 = null;
			if (!(wt6.length && !wt6.includes("infoTrigger"))) {
				const ba = String(it.blackAfter ?? "");
				const plainA = (a) => a.replace(/[*_]/g, "").trim();
				const okA = (a) => /[\p{L}\p{N}]/u.test(plainA(a)) && plainA(a).split(/\s+/).length <= (_pa6.max_anchor_words ?? 6);
				const lead = _pa6.def_lead_pattern ?? "(?:definition(?:\\s+when\\s+hovered)?\\s*:\\s*)?";
				const m6 = ba.match(new RegExp("^\\s*([^()\\[\\]\\n]{1,80}?)\\s*\\(\\s*" + lead + "([^()]{1,240}?)\\s*\\)([\\s\\S]*)$", "iu"));
				if (m6 && okA(m6[1]) && /\p{L}/u.test(m6[2])) pre6 = { anchor: m6[1].trim(), def: m6[2].trim(), rest: m6[3], consume: [] };
				else if (!/[()]/.test(ba) && okA(ba)) {
					const a1 = items[i + 1], a2 = items[i + 2];
					const red6 = (x) => String(x?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim();
					if (a1 && a2 && a1.type === "tag" && a2.type === "tag" && a1.consumedBy === undefined && a2.consumedBy === undefined
						&& red6(a1) === "(" && /^\)/.test(red6(a2)) && /\p{L}/u.test(String(a1.blackAfter ?? ""))) {
						const d6 = String(a1.blackAfter).trim().replace(new RegExp("^" + lead, "i"), "").trim();
						pre6 = { anchor: ba.trim(), def: d6, rest: red6(a2).slice(1) + String(a2.blackAfter ?? ""), consume: [a1, a2] };
					}
				}
			}
			if (pre6 && pre6.def && !InteractiveScanner.#hoverDefIsInstruction(pre6.def)) {
				const IT0 = String.fromCharCode(0xE000), IT1 = String.fromCharCode(0xE001);
				const rest = String(pre6.rest ?? "").replace(/^\s+/, "");
				const piece = pre6.anchor + IT0 + pre6.def + IT1 + (rest ? (/^(?:\*\*|__|\*)?[,.;:!?)]/.test(rest) ? "" : " ") + rest : "");
				let host = null;
				for (let h = i - 1; h >= 0; h--) {
					const c = items[h];
					const t = c?.type === "black" ? c.text : c?.blackAfter;
					if (!String(t ?? "").trim()) continue;
					if (c.block !== undefined && c.block === it.block && !InteractiveScanner.#urlTailHost(t)) host = c;
					break;
				}
				if (host) {
					const base = String(host.type === "black" ? host.text : host.blackAfter).replace(/\s+$/, "") + " " + piece;
					if (host.type === "black") host.text = base; else host.blackAfter = base;
					it.type = "black"; it.text = ""; it.blackAfter = "";
				} else {
					it.type = "black"; it.text = piece; it.blackAfter = "";
				}
				for (const c of pre6.consume) { c.type = "black"; c.text = ""; c.blackAfter = ""; }
				return true;
			}
		}
		// (A7) THE ANCHOR BEFORE ITS MARKER, THE DEFINITION IN PARENTHESES AFTER IT — the mirror of (A6): «your Hoa ako
		// [hover] (learning partner)». The definition weaves onto the words before the marker in the same source paragraph: a
		// bold / italic run ending there is the anchor already; otherwise the trailing Māori-alphabet term (≤ max_anchor_words,
		// no stop word) is wrapped as one anchor (the U+E005 … U+E006 pair). Data split_bracket.post_anchor_paren; env HOVERPOSTANCHOR_OFF.
		const _pa7 = split?.post_anchor_paren;
		if (_pa7 && _pa7.enabled !== false && splitOff && !leadingAnchor
			&& !(typeof process !== "undefined" && process.env && process.env[_pa7.env ?? "HOVERPOSTANCHOR_OFF"])
			&& new RegExp(_pa6?.bare_head_pattern ?? "^\\[\\s*(?:hover|roll\\s*-?\\s*over|rollover|mouse\\s*-?\\s*over|mouseover)(?:\\s+(?:definition|defn|def|text|info))*\\s*\\]\\s*$", "i").test(rawMarker)) {
			const m7 = String(it.blackAfter ?? "").match(/^\s*\(\s*([^()]{1,160}?)\s*\)([\s\S]*)$/u);
			let host7 = null;
			for (let h = i - 1; h >= 0 && m7; h--) {
				const c = items[h];
				const t = c?.type === "black" ? c.text : c?.blackAfter;
				if (!String(t ?? "").trim()) continue;
				if (c.block !== undefined && c.block === it.block && !InteractiveScanner.#urlTailHost(t)) host7 = c;
				break;
			}
			if (m7 && host7 && /\p{L}/u.test(m7[1]) && !InteractiveScanner.#hoverDefIsInstruction(m7[1])) {
				const key = host7.type === "black" ? "text" : "blackAfter";
				let t = String(host7[key]).replace(/\s+$/, "");
				if (!/(?:\*\*|__|\*|_)$/.test(t)) {
					const stop = new Set((_pa7.stop_words ?? []).map((w) => String(w).toLowerCase()));
					const words = t.split(/\s+/);
					const reo = (w) => { const L = w.replace(/[^\p{L}]/gu, ""); return !!L && w === w.replace(/[^\p{L}\p{N}'’ʻ-]/gu, "") && !/[bcdfgjlqsvxyz]/i.test(L.normalize("NFD").replace(/\p{M}/gu, "").replace(/ng/gi, "")) && !stop.has(L.toLowerCase()); };
					let k = 0;
					while (k < (_pa7.max_anchor_words ?? 3) && k < words.length && reo(words[words.length - 1 - k])) k++;
					if (k > 1) {
						const anchor = words.slice(-k).join(" ");
						t = words.slice(0, -k).join(" ") + (words.length > k ? " " : "") + String.fromCharCode(0xE005) + anchor + String.fromCharCode(0xE006);
					} else if (k === 0) t = null;
				}
				if (t !== null) {
					const IT0 = String.fromCharCode(0xE000), IT1 = String.fromCharCode(0xE001);
					const rest = String(m7[2] ?? "").replace(/^\s+/, "");
					host7[key] = t + IT0 + m7[1].trim() + IT1 + (rest ? (/^(?:\*\*|__|\*)?[,.;:!?)]/.test(rest) ? "" : " ") + rest : "");
					it.type = "black"; it.text = ""; it.blackAfter = "";
					return true;
				}
			}
		}
		const skipKw = cfg.skip_if_tag_keyword ? new RegExp(cfg.skip_if_tag_keyword, "i") : null;
		if (skipKw && skipKw.test(rawMarker)) return false;        // a "trigger" form → handled by the single-bracket inline trigger logic instead
		const prim = it.parse?.primary;
		if (prim && prim.directive === "INTERACTIVE" && normaliser) {
			const wt = normaliser.GetWidgetTypes(prim.tag) ?? [];
			if (wt.length && !wt.includes("infoTrigger")) return false;   // a real widget, not a tooltip
		}
		// recover the DEFINITION (original case). Split the marker into its FIRST bracket +
		// whatever trails it INSIDE the span. A colon-def INSIDE the bracket ("[hover: DEF]",
		// "[hover on X: DEF]") is form (A) — text after the "]" (e.g. a sentence "." the writer
		// left inside the red span: "[hover: …]. ") is then sentence TAIL, NOT the def. Only when
		// the bracket holds NO colon-def is the text AFTER the "]" the def — form (C) "[hover text]
		// Describing words.". This ordering stops a trailing "]." from being mis-read as a 1-char
		// def (as CEDO202's "sustainably" would otherwise get info=".").
		let def = "", tail = "", consumeNext = false, contItem = it;
		const mk = rawMarker.match(/^\[([^\]]*)\]([\s\S]*)$/);
		if (mk) {
			const inner = mk[1].trim();
			const afterBracket = mk[2].trim();
			const colon = inner.match(/^[^:]*:\s*([\s\S]+)$/);
			// Form (A) with the writer's OTHER separators: after the head words, "=" / a spaced
			// dash / a quoted payload (`[hover = wellbeing].` TWHK903, `[hover – a phrase or part of sentence…].` EXBP901,
			// `[hover “anticipating what to do next”].` XLP06) — the bracket holds the definition, so the "." after it is the
			// sentence's tail; form (C) would read that "." as the definition (info="."). Form (C) itself is unchanged (it
			// does not require a letter: markers left unwoven would split paragraphs, as in ENGI101 1.1).
			// Data hover_definition_inline.def_clean.weave_separators; env HOVERDEFCLEAN_OFF.
			const _dcw = cfg.def_clean;
			// The flag has its own env (weave_separators_env; WEAVESEP_OFF turns it off).
			const _dcwOn = _dcw && _dcw.enabled !== false && _dcw.weave_separators !== false
				&& !(typeof process !== "undefined" && process.env && (process.env[_dcw.env ?? "HOVERDEFCLEAN_OFF"]
					|| process.env[_dcw.weave_separators_env ?? "WEAVESEP_OFF"]));
			let sepDef = "";
			if (_dcwOn && !(colon && colon[1].trim())) {
				const hw = _dcw.head_words_pattern
					?? "(?:hover|roll\\s*-?\\s*over|rollover|mouse\\s*-?\\s*over|mouseover|define)(?:\\s+(?:definition|defn|def|text|info|information))*";
				// a hyphen followed by a space separates too (def_clean.hyphen_separator; env HOVERHYPHEN_OFF) — only where the
				// render stitch (ContentConverter's definition weave, which reads a SUBTAG marker) will not, and only right after a
				// word: a marker typed after a full stop has no word to hover here
				const _hy = _dcw.hyphen_separator;
				const _pv = items[i - 1];
				const _pvText = String((_pv?.type === "black" ? _pv.text : _pv?.blackAfter) ?? "");
				const _sep = _hy && _hy.enabled !== false && _hy.pattern
					&& !(typeof process !== "undefined" && process.env && process.env[_hy.env ?? "HOVERHYPHEN_OFF"])
					&& it.parse?.primary?.directive !== "SUBTAG" && _pv && _pv.block === it.block
					&& new RegExp(_hy.after_word_pattern ?? "[\\p{L}\\p{N}][’'\"”)*_]*\\s*$", "u").test(_pvText)
					? "(?:" + (_dcw.separator_class ?? "[=–—]") + "|" + _hy.pattern + ")" : (_dcw.separator_class ?? "[=–—]");
				const hm = inner.match(new RegExp("^" + hw + "\\s*" + _sep + "\\s*([\\s\\S]+)$", "iu"))
					?? inner.match(new RegExp("^" + hw + "\\s*[“\"‘']([^”\"’']+)[”\"’']\\s*$", "iu"));
				if (hm && /\p{L}/u.test(hm[1])) sepDef = hm[1].trim();
			}
			if (colon && colon[1].trim()) { def = colon[1].trim(); tail = afterBracket; }   // (A)
			else if (sepDef) { def = sepDef; tail = afterBracket; }                         // (A) the other separators
			else if (afterBracket) { def = afterBracket; }                                  // (C)
			// (A5) THE PAREN DEF: a CLOSED bare `[hover]` whose definition the writer typed
			// in parentheses right after it, black — XDLS902 `Hoa ako [hover] (learning partner) could find a class…` (the
			// gold's infoTrigger carries exactly that definition). With no def found the tag and the rest of the sentence
			// would go into a red Writers Note. The parenthesis is the def; the sentence continues after it.
			// Data split_bracket.paren_def; env HOVERPAREN_OFF.
			else {
				const pd = split?.paren_def;
				if (pd && pd.enabled !== false && splitOff
					&& !(typeof process !== "undefined" && process.env && process.env[pd.env || "HOVERPAREN_OFF"])
					&& new RegExp(pd.inner_pattern ?? "^hover$", "i").test(inner)) {
					const pm = String(it.blackAfter ?? "").match(new RegExp(pd.def_pattern ?? "^\\s*\\(([^()]{1,120})\\)\\s*([\\s\\S]*)$"));
					if (pm && /\p{L}/u.test(pm[1])) {
						def = pm[1].trim();
						// a continuation that opens with punctuation (`(learning partner), and as you…`) joins with no space
						if (/^[,.;:!?)]/.test(pm[2])) { tail = pm[2].trim(); it.blackAfter = ""; } else it.blackAfter = pm[2];
					}
				}
			}
		}
		// (A2) the marker yields no self-def — pull it from the FOLLOWING red/black item. NOT for the writer's DEFINITIONS
		// BLOCK (a request ending at its colon — «[Rollover definitions please:» — followed by «word – definition» lines):
		// its entries define the red words of the paragraphs before it, so the whole block is left for
		// ContentConverter's red-word pass (Emit_Templates.elements.inline_red_words.in_sentence.writer_definitions; env
		// REDWORDDEF_OFF) instead of the first entry being taken as this marker's definition.
		const _wdS = DataService.Data.EmitTemplates.elements?.inline_red_words?.in_sentence?.writer_definitions;
		const _defBlockOpener = !!_wdS && _wdS.enabled !== false && /:\s*$/.test(rawMarker)
			&& !(typeof process !== "undefined" && process.env && process.env[_wdS.env ?? "REDWORDDEF_OFF"])
			&& new RegExp(_wdS.open_pattern ?? "(?:roll\\s*-?\\s*over|hover)\\s+definitions?\\b", "iu").test(rawMarker)
			&& new RegExp(_wdS.entry_pattern ?? "^(.{1,40}?)\\s+[–—-]\\s+(.{2,})$", "u").test(String(items[i + 1]?.text ?? "")
				.replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/\s+/g, " ").replace(/\]\s*$/, "").trim());
		if (_defBlockOpener) return false;
		// a black tail that is ONLY a separator («[roll over defn» + «: » + the red definition, GEO1006) counts as an empty
		// tail here, and the next red run that CLOSES the bracket is accepted whatever tag its words resolve to (never an
		// interactive). Data split_bracket.separator_tail; env HOVERSEPTAIL_OFF.
		const _st = split?.separator_tail;
		const _sepTail = !def && splitOff && !!_st && _st.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[_st.env ?? "HOVERSEPTAIL_OFF"])
			&& new RegExp(_st.tail_pattern ?? "^\\s*[:–—-]\\s*$", "u").test(String(it.blackAfter ?? ""))
			&& /\]\s*$/.test(String(items[i + 1]?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, ""));
		if (_sepTail) it.blackAfter = "";
		if (!def && splitOff && split.unclosed_next_item !== false && !String(it.blackAfter ?? "").trim()) {
			const nxt = items[i + 1];
			const nxtPrim = nxt && nxt.parse && nxt.parse.primary;
			const nxtOk = nxt && nxt.consumedBy === undefined && (nxt.type === "black"
				|| (nxt.type === "tag" && (!nxtPrim || nxtPrim.directive !== "INTERACTIVE")
					&& (_sepTail || nxt.parse?.class === "instruction" || nxt.parse?.class === "noise")));
			if (nxtOk) {
				const dtxt = String(nxt.text ?? "")
					.replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "")
					.replace(/^\s*\]\s*/, "").replace(/\s*\]\s*$/, "").trim();   // drop a stray late "]"
				if (dtxt) { def = dtxt; tail = ""; consumeNext = true; contItem = nxt; }
			}
		}
		// (A4) DEF-IN-OWN-BLACK-TAIL — module ENGJ403's standard hover idiom: a red "[hover
		// info ‘pitch’:" span with NO closing "]", the DEFINITION as the span's OWN black tail
		// ("When you share your script main idea."), then a bare "]" red span whose own black
		// tail continues the sentence. The (A2) shape above requires an EMPTY own tail, so this
		// form would fall through and leak as a "Writers Note:" + a fragmented paragraph — the
		// human weaves the quoted word as <span class="infoTrigger">. The def comes from the
		// marker's own black tail; the stray "]" closer span is consumed and ITS black tail
		// rejoins the sentence. Data split_bracket.def_black_tail; env HOVERTAIL_OFF.
		if (!def && splitOff && split.def_black_tail !== false && !rawMarker.includes("]")
			&& !(typeof process !== "undefined" && process.env && process.env.HOVERTAIL_OFF)) {
			const ownBlack = String(it.blackAfter ?? "").trim();
			let blackClose = null;
			if (ownBlack) {
				def = ownBlack.replace(/\s*\]\s*$/, "").trim();
				// (a) the def's FIRST LETTER(S) typed red with the marker (`[roll over definition: T` + black
				// `o move to…`, SSFUN03): the text after the unclosed marker's colon heads the def, joined as the source
				// joins it — a space when the black tail opens with one or the red run ENDS with one (the run's own
				// space shows as two before the extractor's one-space pad: `for␣␣` + `the rights…`, but `T␣` + `o move…`);
				// (b) a `]` the writer typed BLACK ends the def there — the rest is the sentence again (GEO1006 `…a river
				// follows.] is often narrow…` would otherwise put the whole paragraph in the tooltip). Data split_bracket.
				// def_black_tail_head; env HOVERTAILHEAD_OFF.
				if (split.def_black_tail_head !== false
					&& !(typeof process !== "undefined" && process.env && process.env[split.def_black_tail_head_env ?? "HOVERTAILHEAD_OFF"])) {
					const hh = rawMarker.match(/:\s*([^:\[\]]{1,60}?)\s*$/);
					const redText = String(it.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "");
					const spaced = /^\s/.test(String(it.blackAfter ?? "")) || /\s{2,}$/.test(redText);
					if (hh && /[\p{L}\p{N}]/u.test(hh[1])) def = hh[1] + (spaced ? " " : "") + def;
					const cb = def.indexOf("]");
					if (cb > 0) { blackClose = def.slice(cb + 1).trim(); def = def.slice(0, cb).trim(); }
				}
				it.blackAfter = blackClose ?? "";                     // (b) the sentence continues on this item's own tail
				const nxt = items[i + 1];
				const ntext = nxt ? String(nxt.text ?? "")
					.replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim() : "";
				if (blackClose === null && nxt && nxt.consumedBy === undefined && nxt.type === "tag"
					&& (nxt.parse?.class === "noise" || nxt.parse?.class === "instruction")
					&& /^\]$/.test(ntext)) {
					consumeNext = true; contItem = nxt;   // its black tail = the sentence continuation
				}
			}
		}
		if (!def) return false;                                    // no def → leave untouched
		// A recovered "def" that reads as a writer INSTRUCTION (e.g. "For each concept, please
		// have the rollover definitions below. Ngā mihi") is not a genuine definition: CONSUME the
		// marker exactly like the no-anchor branch does (the finished page strips instructions
		// like this). NOT a plain decline — if this marker's text happens to contain a word like
		// "image", ordinary handling elsewhere could mis-resolve it into an extra placeholder
		// <img> that then wrongly absorbs the NEXT bare URL out of its own line, corrupting an
		// unrelated link. The tail/continuation stay as plain body; nothing is reordered or
		// leaked. Data elements.hover_weave_hygiene.instruction_cue_pattern; env HOVERHYG_OFF.
		if (InteractiveScanner.#hoverDefIsInstruction(def)) {
			const cont = String(contItem.blackAfter ?? "").trim();
			it.type = "black"; it.text = ((leadingAnchor ? `${leadingAnchor} ` : "") + tail + (cont ? ` ${cont}` : "")).trim(); it.blackAfter = "";
			if (consumeNext) { contItem.type = "black"; contItem.text = ""; contItem.blackAfter = ""; }
			return true;
		}
		const IT0 = String.fromCharCode(0xE000), IT1 = String.fromCharCode(0xE001);
		const sentinel = IT0 + def + IT1;
		const blackCont = String(contItem.blackAfter ?? "").trim();
		// QUOTED NAMED ANCHOR (with A4 above): the writer names the hovered
		// word in quotes inside the marker head — "[hover info ‘pitch’: …" — so the
		// sentinel should attach to THAT word in the preceding host prose (its LAST
		// occurrence), not blindly to the host's final word. When the quoted word is
		// not found in the host, fall back to the plain last-word append (unchanged).
		const qm = rawMarker.match(/^\[[^\]:]*?['‘"]([^'’"‘\]]+)['’"]/);
		const quotedAnchor = qm ? qm[1].trim() : "";
		// THE UNQUOTED NAMED ANCHOR. The writer names the hovered word WITHOUT quotes — "[Rollover definition
		// for supreme: …]" typed on its own line after the paragraph (HIS1005), "[Hover on identities: …]" inline after
		// the word (ARFUN01), "[roll over definition mamae: …]" (HIS1006). A plain append puts the sentinel after the
		// host's LAST word; a host that ends a sentence has none, so inlineMarkup would drop the definition (writer
		// content lost). The named TERM is found in the nearest `lookback` text items (whole word, case-insensitive,
		// never inside an earlier woven definition) — its FIRST occurrence for a standalone definition line, its LAST
		// for an inline marker. No TERM / no match → the plain last-word append. Data
		// elements.hover_definition_inline.named_anchor   Env HOVERNAMED_OFF
		const _na = cfg.named_anchor;
		let namedHost = null, namedBase = "", namedAt = -1;
		if (!quotedAnchor && !leadingAnchor && _na && _na.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[_na.env ?? "HOVERNAMED_OFF"])) {
			let term = "";
			for (const p of (_na.patterns ?? [])) {
				const m = new RegExp(p, "iu").exec(rawMarker);
				if (m && m[1] && /\p{L}/u.test(m[1])) { term = m[1].replace(/\s+/g, " ").trim(); break; }
			}
			if (term && _na.strip_lead_article !== false) term = term.replace(/^(?:the|a|an)\s+/i, "");
			if (term && /\p{L}/u.test(term)) {
				const esc = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
				const termRe = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${esc}(?![\\p{L}\\p{M}\\p{N}])`, "giu");
				const inSentinel = (s, at) => s.lastIndexOf(IT0, at) > s.lastIndexOf(IT1, at);
				// an INLINE marker (the nearest text shares its source paragraph) searches only that paragraph — a
				// term the writer mistyped (ARFUN05 "setting. [hover on time: Where is the story taking place?]")
				// must not reach back into another bullet; only a STANDALONE definition line looks back.
				let budget = it._ownLineHover ? (cfg.inside_box?.own_line_lookback ?? 6) : (_na.lookback ?? 3), first = true, inlineMarker = false;
				for (let h2 = i - 1; h2 >= 0 && budget > 0; h2--) {
					const cand = items[h2];
					if (!cand || cand.type === "table") break;
					const ctext = cand.type === "black" ? cand.text : cand.blackAfter;
					if (!String(ctext ?? "").trim()) continue;
					if (first) { inlineMarker = cand.block !== undefined && cand.block === it.block; first = false; }
					else if (inlineMarker) break;
					budget--;
					if (InteractiveScanner.#urlTailHost(ctext)) break;
					let s = String(ctext ?? "").replace(/\s+$/, "");            // = hostBase (declared below)
					if (leadOrphan) s = s.replace(/\s*\[\s*$/, "");
					const hits = [];
					termRe.lastIndex = 0;
					let m;
					while ((m = termRe.exec(s)) !== null) {
						let e = m.index + m[0].length;
						while (e < s.length && /[*_]/.test(s[e])) e++;
						// never inside an earlier woven definition, never a word that already carries one
						if (!inSentinel(s, m.index) && s[e] !== IT0) hits.push({ m, e });
						if (termRe.lastIndex === m.index) termRe.lastIndex++;
					}
					if (!hits.length) continue;
					const occ = inlineMarker ? (_na.inline_occurrence ?? "last") : (_na.standalone_occurrence ?? "first");
					const pick = occ === "first" ? hits[0] : hits[hits.length - 1];
					namedHost = cand; namedBase = s; namedAt = pick.e;   // after a closing ** / * so a bold anchor wraps whole
					break;
				}
			}
		}
		// what rejoins the line after the woven span: the sentence TAIL (attached directly, e.g.
		// a ".") then the following black continuation (space-separated).
		// For the ANCHOR-BEFORE-BRACKET form (A3 above), the hovered word was lifted off the marker
		// span; re-attach it to the host RIGHT BEFORE the sentinel so #inlineMarkup wraps THAT word
		// (not the host's own last word). e.g. host "He kākano ahau i ruia mai i" + " Rangiātea" +
		// sentinel(def).
		// A continuation that opens with punctuation (`ākonga [hover=student], kaimahi…`, XWHA02) joins with no
		// space — `ākonga</span>, kaimahi`, the gold's form (as the paren-def form does). Data def_clean; env HOVERDEFCLEAN_OFF.
		const _dcj = cfg.def_clean;
		const _joinTight = !!(_dcj && _dcj.enabled !== false && _dcj.tight_punct_join !== false && /^[,.;:!?)]/.test(String(blackCont ?? ""))
			&& !(typeof process !== "undefined" && process.env && process.env[_dcj.env ?? "HOVERDEFCLEAN_OFF"]));
		const append = (leadingAnchor ? ` ${leadingAnchor}` : "") + sentinel + tail + (blackCont ? (_joinTight ? "" : " ") + blackCont : "");
		// anchor host = nearest PRECEDING item that still carries text (skip consumed empties).
		// A candidate whose trailing text is a bare URL (e.g. an [image]/[Image link] item's media
		// reference) can NEVER host the sentinel: the URL-detection machinery reads straight through
		// the private-use characters, corrupting the URL entirely and leaving stray characters
		// visible in the output. When the adjacent context is media rather than prose, there's no
		// real word to anchor the definition to — fall to the no-anchor branch below (the
		// definition is dropped, the marker is consumed). Data
		// elements.hover_weave_hygiene.url_host_skip; env HOVERHYG_OFF.
		let h = i - 1, host = null;
		while (h >= 0) {
			const cand = items[h];
			const ctext = cand.type === "black" ? cand.text : cand.blackAfter;
			if (String(ctext ?? "").trim()) {
				if (InteractiveScanner.#urlTailHost(ctext)) { host = null; break; }
				host = cand; break;
			}
			h--;
		}
		// strip a trailing orphaned "[" (A1) off the host so "regions [" never leaks
		const hostBase = (s) => { let b = String(s ?? "").replace(/\s+$/, ""); if (leadOrphan) b = b.replace(/\s*\[\s*$/, ""); return b; };
		// weave: quoted named anchor → the sentinel lands right after the LAST occurrence
		// of that word in the host prose; otherwise the plain append (last word).
		const weaveInto = (base) => {
			if (quotedAnchor) {
				const w = quotedAnchor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
				const re = new RegExp(`\\b(${w})\\b(?![\\s\\S]*\\b${w}\\b)`, "i");
				if (re.test(base)) {
					return base.replace(re, `$1${sentinel}`)
						+ tail + (blackCont ? ` ${blackCont}` : "");
				}
			}
			return base + append;
		};
		// The unquoted named anchor found (see above) — weave onto THAT word. An inline marker's
		// continuation rejoins its own host exactly as the plain path does; a standalone definition line's
		// own trailing text stays its own paragraph (never glued onto a foreign one).
		if (namedHost) {
			const woven = namedBase.slice(0, namedAt) + sentinel + namedBase.slice(namedAt);
			const rest = tail + (blackCont ? ` ${blackCont}` : "");
			const setT = (x, t) => { if (x.type === "black") x.text = t; else x.blackAfter = t; };
			const standalone = !(namedHost.block !== undefined && namedHost.block === it.block);
			if (namedHost === host && !standalone) {
				setT(namedHost, woven + rest);
				it.type = "black"; it.text = ""; it.blackAfter = "";
			} else {
				setT(namedHost, woven);
				// a hand-off page prints the writer's own paragraphs: the meaning's paragraph goes with the word's (inside_box)
				if (standalone && namedHost.block && it.block && InteractiveScanner.#insideBoxCfg()) (namedHost.block._hoverBlocks ??= []).push(it.block);
				if (!standalone && host && host !== namedHost && rest.trim()) {
					setT(host, hostBase(host.type === "black" ? host.text : host.blackAfter) + rest);
					it.type = "black"; it.text = ""; it.blackAfter = "";
				} else {
					it.type = "black"; it.text = rest.trim(); it.blackAfter = "";
				}
			}
			if (consumeNext) { contItem.type = "black"; contItem.text = ""; contItem.blackAfter = ""; }
			return true;
		}
		if (host && host.type === "black") {
			host.text = weaveInto(hostBase(host.text));
		} else if (host) {
			host.blackAfter = weaveInto(hostBase(host.blackAfter));
		} else {
			// no usable anchor word → keep the lifted anchor + tail/continuation as plain body, drop the def
			it.type = "black"; it.text = ((leadingAnchor ? `${leadingAnchor} ` : "") + tail + (blackCont ? ` ${blackCont}` : "")).trim(); it.blackAfter = "";
			if (consumeNext) { contItem.type = "black"; contItem.text = ""; contItem.blackAfter = ""; }
			return true;
		}
		it.type = "black"; it.text = ""; it.blackAfter = "";
		if (consumeNext) { contItem.type = "black"; contItem.text = ""; contItem.blackAfter = ""; }
		return true;
	};

	/**
	 * The modifier = whatever meaningful text rode along with the
	 * invocation: the tag fragment's remainder ("autocheck"), plus any
	 * secondary non-subtag keywords ("[drag and drop quiz]").
	 *
	 * @returns {string} "" when there is none
	 */
	static #modifierFor(item) {
		const parts = [];
		for (const t of item.parse.tags) {
			if (t.remainder) parts.push(t.remainder);
		}
		// numbering already captured as activityId — strip leftover digits
		return parts.join(" ").replace(/\b\d+[a-z]?\b/g, "").replace(/\s+/g, " ").trim();
	};

	/**
	 * Files one member item into the bundle, splitting out writer
	 * instructions (they are BOTH bundled and red-flagged — §4 of the
	 * boundary rules: surface now, build later).
	 */
	/** The layout-row test (BoundaryBank._meta.opener_rule.unclassified_activity_lead.layout_row): the captured span holds one
	 *  table with one filled row; every filled cell opens with a prose or side tag and carries only plain element tags; there is a
	 *  prose cell of min_prose_words and a side cell; no member is an interactive tag; no word of the span names a widget or asks
	 *  for a build. A passing table is marked for the page path (block._layoutRow). */
	static #isLayoutRow(bundle, items, lead, normaliser) {
		const cfg = lead?.layout_row, ut = lead?.untyped_table;
		if (!cfg || cfg.enabled === false || !ut || !normaliser || bundle.type !== "unclassified") return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "LAYOUTROW_OFF"]) return false;
		const span = items.slice(bundle.startIndex, bundle.endIndex);
		const tables = span.filter((x) => x.type === "table");
		if (tables.length !== 1) return false;
		if (span.some((x) => x.type === "tag" && x.parse?.primary?.directive === "INTERACTIVE")) return false;
		const filled = (tables[0].block?.rows ?? []).filter((r) => (r ?? []).some((c) => String(c ?? "").trim()));
		if (filled.length !== 1) return false;
		const cells = filled[0].map((c) => String(c ?? "")).filter((c) => c.trim());
		// an activity typed whole in ONE box of a table, its words tagged or not (layout_row.one_box; env LAYOUTBOX_OFF)
		const ob = cfg.one_box && cfg.one_box.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[cfg.one_box.env || "LAYOUTBOX_OFF"]) ? cfg.one_box : null;
		if (cells.length < (ob ? 1 : 2)) return false;
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		const prose = new Set([...(cfg.prose_tags ?? []), ...(ob?.prose_tags ?? [])]), side = new Set(cfg.side_tags ?? []);
		const inner = new Set([...(cfg.inner_tags ?? []), ...(ob?.inner_tags ?? [])]);
		const dropbox = ob?.dropbox_pattern ? new RegExp(ob.dropbox_pattern, "i") : null;
		let hasProse = false, hasSide = false;
		const wordsIn = (c) => c.replace(RED, " ").replace(/https?:\S+/g, " ").split(/[^\p{L}\p{N}’'-]+/u).filter(Boolean).length;
		for (const c of cells) {
			let first = null;
			for (const m of c.matchAll(RED)) {
				const t = normaliser.Parse(m[1])?.primary?.tag;
				if (!t) continue;
				if (!inner.has(t) && !dropbox?.test(m[1])) return false;
				if (first === null) first = t;
			}
			const opens = first !== null && /^\s*\u{1f534}\[RED TEXT\]/u.test(c);
			if (ob && (!opens || (side.has(first) && cells.length === 1))) {
				if (wordsIn(c) < (ob.min_prose_words ?? 12)) return false;
				hasProse = true;
				continue;
			}
			if (!opens) return false;
			if (prose.has(first)) {
				const w = c.replace(RED, " ").split(/[^\p{L}\p{N}’'-]+/u).filter(Boolean).length;
				if (w >= (cfg.min_prose_words ?? 8)) hasProse = true;
			} else if (side.has(first)) hasSide = true;
			else return false;
		}
		if (!hasProse || !(hasSide || (ob && cells.length === 1))) return false;
		if (ob?.deny_pattern && new RegExp(ob.deny_pattern, "iu").test(cells.join(" "))) return false;
		const cellWords = cells.map((c) => c.replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, " ").replace(/https?:\S+/g, " ")).join(" ");
		const words = (span.filter((x) => x.type !== "table")
			.map((x) => (x.type === "black" ? (x.text ?? "") : `${x.text ?? ""} ${x.blackAfter ?? ""} ${(x.parse?.remainders ?? []).join(" ")}`))
			.join(" ") + " " + cellWords).replace(new RegExp(cfg.ignore_pattern || "$^", "gi"), " ");
		if (new RegExp(ob?.widget_pattern || ut.widget_pattern, "i").test(words) || new RegExp(ut.request_pattern, "i").test(words)) return false;
		tables[0].block._layoutRow = true;
		if (ob) tables[0].block._oneBox = true;
		return true;
	}

	/** The picture-row test (BoundaryBank._meta.opener_rule.unclassified_activity_lead.picture_row): the captured span's first table
	 *  has one filled row, each filled cell opens with a red picture reference and holds at most max_cell_words other words;
	 *  a later table carries no red text and no answer mark; no member is an interactive tag; no word of the span outside the tables names a widget or asks for a build. */
	static #isPictureRow(bundle, items, lead) {
		const cfg = lead?.picture_row, ut = lead?.untyped_table;
		if (!cfg || cfg.enabled === false || !ut || bundle.type !== "unclassified") return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "PICTUREROW_OFF"]) return false;
		const span = items.slice(bundle.startIndex, bundle.endIndex);
		const tables = span.filter((x) => x.type === "table");
		if (!tables.length || span.some((x) => x.type === "tag" && x.parse?.primary?.directive === "INTERACTIVE")) return false;
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		const pic = new RegExp(cfg.image_pattern, "i");
		const filled = (tables[0].block?.rows ?? []).filter((r) => (r ?? []).some((c) => String(c ?? "").trim()));
		if (filled.length !== 1) return false;
		for (const c of filled[0].map((x) => String(x ?? "")).filter((x) => x.trim())) {
			const first = [...c.matchAll(RED)][0];
			if (!first || !/^\s*\u{1f534}\[RED TEXT\]/u.test(c) || !pic.test(first[1].trim())) return false;
			const rest = c.replace(RED, " ").replace(/https?:\S+/g, " ").split(/[^\p{L}\p{N}’'-]+/u).filter(Boolean);
			if (rest.length > (cfg.max_cell_words ?? 10)) return false;
		}
		// a later table is the activity's own content only when it carries no red text and no answer mark
		const deny = new RegExp(ut.cell_deny_pattern, "iu");
		for (const t of tables.slice(1)) for (const c of (t.block?.rows ?? []).flat().map((x) => String(x ?? "")))
			if (/\[RED TEXT\]/.test(c) || deny.test(c)) return false;
		const words = span.filter((x) => x.type !== "table")
			.map((x) => (x.type === "black" ? (x.text ?? "") : `${x.text ?? ""} ${x.blackAfter ?? ""} ${(x.parse?.remainders ?? []).join(" ")}`)).join(" ");
		return !new RegExp(cfg.widget_pattern || ut.widget_pattern, "i").test(words);
	}

	/** The reading-table test (BoundaryBank._meta.opener_rule.unclassified_activity_lead.reading_table): the captured
	 *  span holds exactly one table, as its last item; every cell is plain (cell_deny_pattern finds nothing); the
	 *  title and lead words match read_pattern and not widget_pattern. */
	static #isReadingTable(bundle, items, cfg) {
		if (!cfg || cfg.enabled === false || bundle.type !== "unclassified") return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "READTABLE_OFF"]) return false;
		const span = items.slice(bundle.startIndex, bundle.endIndex);
		const tables = span.filter((x) => x.type === "table");
		if (tables.length !== 1 || span[span.length - 1] !== tables[0]) return false;
		const deny = new RegExp(cfg.cell_deny_pattern || "🔴|\\[|https?://", "u");
		const cells = (tables[0].block?.rows ?? []).flat().map((c) => String(c ?? ""));
		if (cells.filter((c) => c.trim()).length < 2 || cells.some((c) => deny.test(c))) return false;
		// a first row holding a choice column (Correct / Incorrect, True / False …) frames a quiz
		const choice = cfg.choice_header_pattern ? new RegExp(cfg.choice_header_pattern, "i") : null;
		const firstRow = (tables[0].block?.rows?.[0] ?? []).map((c) => String(c ?? "").replace(/\*\*|__/g, "").trim());
		if (choice && firstRow.filter((c) => choice.test(c)).length >= (cfg.choice_header_min ?? 2)) return false;
		const words = span.filter((x) => x.type !== "table")
			.map((x) => (x.type === "black" ? (x.text ?? "") : `${x.blackAfter ?? ""} ${(x.parse?.remainders ?? []).join(" ")}`))
			.join(" ");
		return new RegExp(cfg.read_pattern, "i").test(words) && !new RegExp(cfg.widget_pattern, "i").test(words);
	}

	/** The untyped-table test (BoundaryBank._meta.opener_rule.unclassified_activity_lead.untyped_table): the captured span
	 *  holds a table; no member is an interactive tag; no cell carries an answer mark (cell_deny_pattern); and no word of the
	 *  span — black text, a tag's own text and words, every word inside a cell — names a widget idea (widget_pattern) or asks
	 *  for a build (request_pattern). */
	static #isUntypedContentTable(bundle, items, cfg, run) {
		if (!cfg || cfg.enabled === false || bundle.type !== "unclassified") return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "UNTYPEDTABLE_OFF"]) return false;
		// only the module families whose human builds show such a table as content (code_pattern; the others build a widget)
		let any = null;
		if (cfg.code_pattern && !new RegExp(cfg.code_pattern, "i").test(String(run?.moduleCode ?? ""))) {
			// …plus the families measured since (untyped_table.extra_families; env UNTYPEDEXTRA_OFF)
			const xf = cfg.extra_families;
			if (!(xf && xf.enabled !== false && xf.code_pattern && !(typeof process !== "undefined" && process.env && process.env[xf.env || "UNTYPEDEXTRA_OFF"])
				&& new RegExp(xf.code_pattern, "i").test(String(run?.moduleCode ?? "")))) {
				// …plus every other family when the activity's own words ask for no widget (untyped_table.any_family; env UNTYPEDANY_OFF)
				any = cfg.any_family;
				if (!any || any.enabled === false || (typeof process !== "undefined" && process.env && process.env[any.env || "UNTYPEDANY_OFF"])) return false;
			}
		}
		const span = items.slice(bundle.startIndex, bundle.endIndex);
		const tables = span.filter((x) => x.type === "table");
		if (!tables.length) return false;
		if (span.some((x) => x.type === "tag" && x.parse?.primary?.directive === "INTERACTIVE")) return false;
		if (this.#isLearnerTable(span, tables, cfg)) { bundle._taskTable = true; return true; }
		const cells = tables.flatMap((t) => (t.block?.rows ?? []).flat().map((c) => String(c ?? "")));
		if (cells.some((c) => new RegExp(cfg.cell_deny_pattern, "iu").test(c))) return false;
		// red WORDS in a cell are the writer's note or answer key («Correct answer is 20») — shown as table text they would reach
		// the learner: only a bracketed heading / body / picture tag (cell_red_allowed_pattern) may stand in a cell read as content
		if (cfg.cell_red_allowed_pattern) {
			const ok = new RegExp(cfg.cell_red_allowed_pattern, "i");
			for (const c of cells) for (const m of c.matchAll(/\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]/g)) {
				const t = m[1].replace(/\u{1f534}/gu, "").replace(/\s+/g, " ").trim();
				if (t && !ok.test(t)) return false;
			}
		}
		// every word of the cells counts too, black and red: a bilingual activity types its instruction INSIDE the table
		// («[Body] Click on the word that is spelt …» in a reo / English row)
		const cellWords = cells.map((c) => c.replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, " ")).join(" ");
		const words = span.filter((x) => x.type !== "table")
			.map((x) => (x.type === "black" ? (x.text ?? "") : `${x.text ?? ""} ${x.blackAfter ?? ""} ${(x.parse?.remainders ?? []).join(" ")}`))
			.join(" ") + " " + cellWords;
		// a table of the developer's own material (a merge brief) stays in the box, never shown to the learner (developer_pattern)
		if (cfg.developer_pattern && new RegExp(cfg.developer_pattern, "i").test(words)) return false;
		// everyday words of a task («choose three of the sentences», «highlight the topic sentence») are no widget request (untyped_table.plain_task; env PLAINTASK_OFF)
		const pt = cfg.plain_task;
		if (pt?.enabled && !(typeof process !== "undefined" && process.env && process.env[pt.env]) && !new RegExp(pt.deny_pattern, "i").test(words)
			&& tables.every((t) => (t.block?.rows ?? []).filter((r) => (r ?? []).some((c) => String(c ?? "").trim())).length >= pt.min_rows)) {
			const own = words.replace(new RegExp(cfg.any_family.ignore_pattern, "gi"), " ").replace(new RegExp(pt.words, "gi"), " ");
			if (![cfg.any_family.deny_pattern, cfg.widget_pattern, cfg.request_pattern].some((p) => new RegExp(p, "i").test(own))) { bundle._taskTable = true; return true; }
		}
		if (any) {
			const filled = (tables[0].block?.rows ?? []).filter((r) => (r ?? []).some((c) => String(c ?? "").trim()));
			const own = words.replace(new RegExp(any.ignore_pattern, "gi"), " ");
			return filled.length >= (any.min_rows ?? 2) && !new RegExp(any.deny_pattern, "i").test(own)
				&& !new RegExp(cfg.widget_pattern, "i").test(own) && !new RegExp(cfg.request_pattern, "i").test(own);
		}
		return !new RegExp(cfg.widget_pattern, "i").test(words) && !new RegExp(cfg.request_pattern, "i").test(words);
	}

	/** A table the learner reads or fills in (untyped_table.learner_table; env LEARNERTABLE_OFF): once the everyday words of a task and of
	 *  its hand-in («upload to dropbox», «tick those you like», «click on the audio») are taken out, no word asks for a widget; a red cell is
	 *  a tag, a request to the designer, or the very word another cell holds («[rākau]» for its sound); no cell gives an answer. */
	static #isLearnerTable(span, tables, cfg) {
		const c = cfg.learner_table;
		if (!c?.enabled || (typeof process !== "undefined" && process.env && process.env[c.env])) return false;
		const plain = (x) => String(x ?? "").replace(/\u{1f534}?\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}?/gu, " ").replace(/\*\*|__/g, "").replace(/\s+/g, " ").trim();
		const rows = tables.map((t) => (t.block?.rows ?? []).map((r) => (r ?? []).map((x) => String(x ?? ""))));
		const cells = rows.flat(2), said = new Set(cells.map((x) => plain(x).toLowerCase()).filter(Boolean));
		if (!said.size || cells.some((x) => new RegExp(c.answer_pattern, "iu").test(x))) return false;
		const red = new RegExp(c.cell_red_pattern, "i");
		for (const x of cells) for (const m of x.matchAll(/\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]/g)) {
			const t = m[1].replace(/\u{1f534}/gu, "").replace(/\s+/g, " ").trim();
			if (t && !red.test(t) && !said.has((/^\[([^\]]+)\]$/.exec(t)?.[1] ?? "").trim().toLowerCase())) return false;
		}
		const filled = (t) => t.filter((r) => r.some((x) => x.trim())).length;
		const form = (t) => t.length >= c.min_rows && t[0].length >= 2 && t[0].every((x) => plain(x)) && filled(t) === 1;
		if (!rows.some((t) => filled(t) >= c.min_rows || form(t))) return false;
		const all = [...span.filter((x) => x.type !== "table").map((x) => (x.type === "black" ? (x.text ?? "") : `${x.text ?? ""} ${x.blackAfter ?? ""}`)),
			...cells.map((x) => x.replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, " "))].join(" ");
		if (new RegExp(c.quiz_pattern, "i").test(all)) return false;
		if (c.refuse_said && new RegExp(c.refuse_said, "i").test(all.replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, "").replace(/\s+/g, " "))) return false;
		const words = all.replace(new RegExp(c.words, "giu"), " ").replace(new RegExp(cfg.any_family.ignore_pattern, "gi"), " ").replace(new RegExp(cfg.plain_task.words, "gi"), " ");
		if ([cfg.any_family.deny_pattern, cfg.widget_pattern, cfg.request_pattern, cfg.plain_task.deny_pattern, cfg.developer_pattern].some((p) => p && new RegExp(p, "i").test(words))) return false;
		for (const [i, t] of tables.entries()) if (t.block && rows[i][0]?.some((x) => /^\s*https?:\/\/\S*(?:istock|shutterstock)/i.test(x))) t.block.firstRowData = true;   // its pictures are the row's content, not column labels
		return true;
	}

	// a run of bubbles that are words alone, each on its own tag's line, stands before a «[Button]» of the page's own
	// (member_rule.text_bubbles_end_before; env BUBNEXTTAG_OFF)
	static #textBubblesEnd(bundle, p, mr) {
		const c = mr?.text_bubbles_end_before;
		return !!c && c.enabled !== false && bundle.type === "speechBubble" && (c.tags ?? []).includes(p?.tag)
			&& !(typeof process !== "undefined" && process.env && process.env[c.env ?? "BUBNEXTTAG_OFF"])
			&& bundle.tables.length === 0 && bundle.memberItems.length > 0
			&& bundle.memberItems.every((m) => m?.type === "tag" && new RegExp(c.bubble_pattern, "iu").test(String(m.text ?? ""))
				&& new RegExp(c.words_pattern, "u").test(String(m.blackAfter ?? "")));
	}

	static #collectMember(bundle, item, run) {
		bundle.memberItems.push(item);
		this.#harvestMedia(bundle, item);

		if (item.type !== "tag") return;
		const parse = item.parse;
		if (parse.class === "instruction" || parse.instructionFragment) {
			// A NUMBERED [title N]/[tilte N] panel delimiter is a STRUCTURAL
			// marker of the title dialect, not a writer instruction (the misspelled
			// "[tilte N]" resolves to no tag and classifies as one): its content — the
			// panel's heading — ships INSIDE the built widget as the accHead, so the red
			// note would duplicate the heading it sits under. Suppressed under exactly the
			// capture rule's fences; nothing is silently stripped — the builder renders
			// every word of the tail, and a DECLINED bundle still shows the marker verbatim
			// in its hand-off dump. env ACCTITLEMEM_OFF.
			const tCfg = DataService.Data.BoundaryBank?._meta?.member_rule?.title_panel_member;
			if (tCfg && tCfg.enabled !== false && (tCfg.types ?? []).includes(bundle.type)
				&& !(typeof process !== "undefined" && process.env && process.env.ACCTITLEMEM_OFF)
				&& new RegExp(tCfg.pattern ?? "^\\[\\s*ti(?:tle|lte)\\s+\\d+\\s*\\]$", "i")
					.test(String(item.text ?? "").trim())) return;
			// the whole span is a writer instruction
			bundle.instructions.push(item.text.replace(/\s+/g, " ").trim());
		}
	};

	/**
	 * Absorb a DIFFERENT-type interactive invocation as a NESTED sub-bundle of the open
	 * host (ONE implementation shared by the per-type map (nested_interactive_absorb) and
	 * the numbered-series containment rule (numbered_series_absorb)). The nested widget is recursively
	 * swallowed into its own sub-bundle (registered for its own cv2-index + manifest entry,
	 * later rendered in place — BUILT when its builder succeeds, else an honest nested
	 * placeholder), a {type:"nested"} marker is pushed into the host's members at the nested
	 * widget's position, and the host keeps walking AFTER the nested widget's members.
	 *
	 * @returns {number} the nested widget's end index (the host resumes there)
	 */
	static #absorbNestedSubBundle(bundle, items, j, next, extra, p, absolute, run, normaliser) {
		const subEntry = DataService.Data.BoundaryBank.interactives[extra] ?? null;
		const subHeadingTerm = subEntry ? subEntry.heading_is_terminator !== false : true;
		const sub = {
			type: extra, canonTag: p.tag,
			modifier: this.#modifierFor(next),
			activityId: null, headingText: "",
			openerItems: [], memberItems: [], tables: [],
			instructions: [], media: [], redFlags: [],
			positionContext: bundle.positionContext,
			startIndex: j, endIndex: j + 1, nested: true,
		};
		this.#collectMember(sub, next, run);             // the nested widget's own opener tag
		// a word's hover note holds its own words only: the panel's text goes on after it (numbered_series_absorb.one_item_types; env ACCWORDNUM_OFF)
		const one = DataService.Data.BoundaryBank._meta?.member_rule?.numbered_series_absorb?.one_item_types ?? [];
		// only where the rest of the panel is plain content: a panel that also holds a table or another interactive is read as before
		const plainPanel = () => {
			for (let k = j + 1; k < items.length; k++) {
				const q = items[k].parse?.primary;
				if (items[k].type === "table") return false;
				if (items[k].type !== "tag" || !q) continue;
				if (q.tag === bundle.type || q.directive === "CONTAINER_CLOSE" || q.directive === "PAGE_BOUNDARY") return true;
				if (q.directive === "INTERACTIVE" && !one.includes(this.#widgetTypeFor(q.tag, q.alias, normaliser))) return false;
			}
			return true;
		};
		const alone = one.includes(extra) && plainPanel() && !(typeof process !== "undefined" && process.env && process.env.ACCWORDNUM_OFF);
		const subEnd = alone ? j + 1 : this.#swallowMembers(sub, items, j + 1, subHeadingTerm, absolute, run, normaliser);
		sub.endIndex = subEnd;
		bundle.memberItems.push({ type: "nested", nestedBundle: sub });
		(bundle.nestedBundles ??= []).push(sub);
		run.AddNote("info", "InteractiveScanner",
			`${bundle.type}: nested [${p.tag}] absorbed as a sub-bundle (${extra}); host continues.`);
		return subEnd;
	}

	/**
	 * THE INLINE HOVER IN A TABLE CELL. For each red span of a table (in block.text
	 * order), true when that span sits inside a hover-definition marker the free-body cell renderer WILL weave onto an
	 * anchor word (`herbicide [🔴hover definition🔴: a spray designed to kill plants]`) — found by running
	 * ListsAndRuns.hoverStitch over each cell exactly as TablesAndGrids.contentTable does (the red markers stripped, one
	 * cell at a time) and reading back the ranges it wove. #interactiveInTable skips such a span, so the table does
	 * not become an un-built infoTrigger box on its account. null = off, no rows, or the cell spans do not line up
	 * with block.text (nothing released). Data elements.hover_definition_inline.table_cell_release; env TABLEHOVER_OFF.
	 */
	static #tableInteractionCue(items, i) {
		// THE FENCE: a table the writer announces as the DATA of an interaction — its own first row ("Match the verbs
		// with their corresponding photos above", DAN1004 1.0 — the gold builds a drag-and-drop) or a lead within
		// cue_lookback text-bearing items before it ("[Interactive: Image with click on points for information]", "Click on
		// the parts…", AGH1007 6.0 — the gold builds a clickDrop image) — keeps the table capture, so its hover markers do not
		// release it into a plain table. Data table_cell_release.interaction_cue_pattern / cue_lookback.
		const cfg = DataService.Data.EmitTemplates?.elements?.hover_definition_inline?.table_cell_release;
		if (!cfg || !cfg.interaction_cue_pattern) return false;
		const re = new RegExp(cfg.interaction_cue_pattern, "iu");
		const strip = (s) => String(s ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ");
		if (re.test(strip((items[i]?.block?.rows?.[0] ?? []).join(" ")))) return true;
		let n = 0;
		for (let h = i - 1; h >= 0 && n < (cfg.cue_lookback ?? 3); h--) {
			const c = items[h];
			if (!c || c.type === "table") break;
			const t = strip(c.type === "black" ? c.text : `${c.text ?? ""} ${c.blackAfter ?? ""}`);
			if (!t.trim()) continue;
			n++;
			if (re.test(t)) return true;
		}
		return false;
	};

	static #inlineHoverSpans(block) {
		const hdi = DataService.Data.EmitTemplates?.elements?.hover_definition_inline;
		const cfg = hdi?.table_cell_release;
		if (!cfg || cfg.enabled === false || hdi.enabled === false || !Array.isArray(block?.rows)) return null;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "TABLEHOVER_OFF"]) return null;
		if (!/\[/.test(block.text ?? "")) return null;
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		const out = [];
		for (const cells of block.rows) {
			for (const cell of (cells ?? [])) {
				const c = String(cell ?? "");
				let stripped = "", last = 0;
				const pos = [];
				for (const m of c.matchAll(RED)) {
					stripped += c.slice(last, m.index);
					// the span's own text without its edge whitespace (a red " [hover definition" starts a space before the marker)
					const lead = m[1].length - m[1].trimStart().length, trail = m[1].length - m[1].trimEnd().length;
					pos.push([stripped.length + lead, stripped.length + Math.max(lead, m[1].length - trail)]);
					stripped += m[1];
					last = m.index + m[0].length;
				}
				if (!pos.length) continue;
				stripped += c.slice(last);
				const woven = [];
				ListsAndRuns.hoverStitch(stripped, woven);
				for (const [s, e] of pos) out.push(woven.some(([ws, we]) => s >= ws && e <= we));
			}
		}
		const total = [...String(block.text ?? "").matchAll(RED)].length;
		return out.length === total && out.some(Boolean) ? out : null;
	};

	/** The writer's bare «[journal]» mark (interactive_builders.unclassified.journal_task_window; env BAREACTTAG_OFF). */
	static #journalTaskMark(item) {
		const cfg = DataService.Data.EmitTemplates.interactive_builders?.unclassified?.journal_task_window;
		if (!cfg || cfg.enabled === false) return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "BAREACTTAG_OFF"]) return false;
		return new RegExp(cfg.pattern ?? "^\\s*\\[\\s*journal\\s*\\]\\s*$", "i").test(String(item.parse?.folded ?? ""));
	};

	/**
	 * Does a table carry an interactive invocation inside its cells?
	 * Scans the table's red spans through the normaliser; the first
	 * INTERACTIVE primary wins (data pattern 8: speech-bubble-in-table-row).
	 *
	 * @returns {Object|null} { type, canonTag } or null
	 */
	/**
	 * THE LETTERED QUESTION RUN WITH NO OPENER (data multiChoiceQuiz.question_blocks.free_body_run). From item i, a run of
	 * questions: a black stem (stem_pattern, not an option line, at most max_stem_words words), then min_options … max_options
	 * black lettered option lines (option_pattern), exactly ONE of them marked — by a following «correct» tag item or the mark
	 * typed in black at the line's end (black_mark_pattern); blank lines between are skipped. Questions follow each other
	 * into one run. Returns the run's end index (exclusive) — at least one complete question — or -1.
	 */
	/**
	 * Is this table a box or a widget typed as a table — its first cell opening with a callout tag (lead_pattern) or a
	 * widget's own tag (widget_lead_pattern)?
	 * Data interactive_builders.unclassified.callout_table_is_layout {enabled, env, lead_pattern, widget_lead_pattern}.
	 * @param {object} item - a table item
	 * @param {string} [key] - which pattern to test
	 * @returns {boolean}
	 */
	/** A table the learner reads before a widget: three rows or more, every cell filled, no red run, link, tick box or gap, no word of a sorting or matching task in the
	 *  lines above it, and a widget's own tag after it in the same activity. Data interactive_builders.unclassified.table_to_read; env READWIDGETTABLE_OFF. */
	static #tableToRead(items, from, at, absolute) {
		const cfg = DataService.Data.EmitTemplates?.interactive_builders?.unclassified?.table_to_read;
		if (!cfg || cfg.enabled === false || (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "READWIDGETTABLE_OFF"])) return false;
		const rows = (items[at]?.block?.rows ?? []).map((r) => (Array.isArray(r) ? r : []).map((c) => String(typeof c === "string" ? c : c?.text ?? "").trim())), deny = new RegExp(cfg.deny_cell_pattern, "iu");
		if (rows.length < cfg.min_rows || rows.some((r) => r.length < 2 || r.some((c) => !c || deny.test(c)))) return false;
		const lead = items.slice(from, at).map((x) => String(x.type === "tag" ? (x.text ?? "") + " " + (x.blackAfter ?? "") : x.text ?? "")).join("\n");
		if (new RegExp(cfg.deny_lead_pattern, "iu").test(lead)) return false;
		for (let k = at + 1; k < items.length; k++) {
			const y = items[k], pp = y.type === "tag" ? y.parse?.primary : null;
			if (y.consumedBy !== undefined || y.type === "table") return false;
			if (!pp) continue;
			if (pp.directive === "INTERACTIVE") return new RegExp(cfg.widget_pattern, "i").test(pp.tag);
			if (pp.tag === "activity" || absolute.has(pp.tag) || pp.directive === "PAGE_BOUNDARY") return false;
		}
		return false;
	}

	/** A table of one row and one cell holding only the writer's own words (no red run, no square-bracket tag): a box round the text.
	 *  Data interactive_builders.unclassified.callout_table_is_layout.prose_box; env PROSEBOXTABLE_OFF. */
	static #proseBoxTable(item) {
		const cfg = DataService.Data.EmitTemplates?.interactive_builders?.unclassified?.callout_table_is_layout?.prose_box;
		if (!cfg || cfg.enabled === false || (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "PROSEBOXTABLE_OFF"])) return false;
		const rows = item?.block?.rows;
		if (!Array.isArray(rows) || rows.length !== 1 || !Array.isArray(rows[0]) || rows[0].length !== 1) return false;
		const c = rows[0][0];
		const raw = String(typeof c === "string" ? c : c?.text ?? "");
		if (/\u{1f534}|\[\/?RED TEXT\]|\[[^\]]{1,60}\]/u.test(raw)) return false;
		return raw.split(/\s+/).filter(Boolean).length >= (cfg.min_words ?? 20);
	}

	static #calloutTable(item, key = "lead_pattern") {
		const cfg = DataService.Data.EmitTemplates?.interactive_builders?.unclassified?.callout_table_is_layout;
		if (!cfg || cfg.enabled === false || !cfg[key]
			|| (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "CALLOUTTABLE_OFF"])) return false;
		const c = item?.block?.rows?.[0]?.[0];
		const first = String(typeof c === "string" ? c : c?.text ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, " ").replace(/\s+/g, " ").trim();
		return new RegExp(cfg[key], "i").test(first);
	}

	/** A table whose first row has a later cell opening with a widget's own tag («picture ║ [speechbubble] …»): the widget's
	 *  table, owned by the normal path. Data interactive_builders.unclassified.callout_table_is_layout.widget_cell_lead; env SPEECHCELL_OFF. */
	static #widgetCellTable(item) {
		const cfg = DataService.Data.EmitTemplates?.interactive_builders?.unclassified?.callout_table_is_layout?.widget_cell_lead;
		if (!cfg || cfg.enabled === false || !cfg.pattern
			|| (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "SPEECHCELL_OFF"])) return false;
		const row = item?.block?.rows?.[0];
		if (!Array.isArray(row)) return false;
		const re = new RegExp(cfg.pattern, "i");
		for (let k = 1; k < row.length; k++) {
			const c = row[k];
			const t = String(typeof c === "string" ? c : c?.text ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, " ").replace(/\s+/g, " ").trim();
			if (re.test(t)) return true;
		}
		return false;
	}

	/**
	 * THE LOOSE QUESTION RUN (data multiChoiceQuiz.loose_question_run; env LOOSEQUIZ_OFF). From item i: a question of one or more
	 * lines, then its choices in one style — numbers from 1, letters from A, circles or bullets — with the right answer marked by a
	 * «[Correct answer]» after the choice, or before it where the choice's own line is only its bullet. Where the questions are
	 * numbered as the choices are, a number that does not follow on, or one whose own choices start again at 1, is the next question.
	 * Returns { end, questions: [{ stem: [line], options: [{ text, correct }] }], auto, some } or null.
	 */
	static #questionHeading(x) {
		const h = DataService.Data.EmitTemplates?.interactive_builders?.multiChoiceQuiz?.loose_question_run?.question_headings;
		if (!h || h.enabled === false || (typeof process !== "undefined" && process.env && process.env[h.env ?? "QUIZHEADS_OFF"])) return x === null ? {} : false;
		if (x === null) return h;
		return x?.type === "tag" && (h.tags ?? []).includes(String(x.parse?.primary?.tag ?? "").toLowerCase()) && new RegExp(h.pattern, "i").test(String(x.blackAfter ?? "").trim());
	}

	/** Marks the heading, or the table that opens with one, standing right after an activity's own table: the activity's box ends before it,
	 *  unless the writer typed an [End activity] further on. */
	static #sectionAfter(items, k) {
		while (k < items.length && items[k]?.type === "black" && !String(items[k].text ?? "").trim()) k++;
		const x = items[k], first = String((x?.block?.rows ?? []).flat().map((c) => (typeof c === "string" ? c : c?.text ?? "")).find((c) => c.trim()) ?? "");
		if (!x || !(x.type === "tag" ? /^h[2-5]$/.test(x.parse?.primary?.tag ?? "") : x.type === "table" && /^\s*\u{1f534}\[RED TEXT\]\s*\[\s*h[2-5]\s*\]/iu.test(first))) return;
		// «Questions» under the table are the task itself
		if (/^\W*(?:questions?|answers?|examples?|instructions?|success criteria|your turn|checklist|feedback|reflections?|task)\b\W*$/i.test(x.type === "tag" ? String(x.blackAfter ?? "") : first.replace(/^[\s\S]*\[\/RED TEXT\]\u{1f534}/u, ""))) return;
		for (let j = k; j < items.length; j++) {
			const p = items[j]?.parse?.primary;
			if (p?.tag === "end activity") return;
			if (p?.tag === "activity" || p?.directive === "PAGE_BOUNDARY" || p?.directive === "SECTION_MARKER") break;
		}
		x._newSection = true;
	}

	/** A drop-down quiz whose choices are lines ends at the writer's «[End activity]»: what follows is the page's (loose_question_run.drop_down; env DDLINES_OFF). */
	static #dropLinesEnd(bundle, items) {
		const c = DataService.Data.EmitTemplates?.interactive_builders?.multiChoiceQuiz?.loose_question_run?.drop_down, ms = bundle.memberItems ?? [];
		if (bundle.type !== "dropDown" || !c || c.enabled === false || (bundle.tables ?? []).length || (typeof process !== "undefined" && process.env && process.env[c.env ?? "DDLINES_OFF"])) return;
		const z = ms.findIndex((m) => m?.type === "tag" && /^\W*end\s+(?:of\s+)?activity\b/i.test(String(m.text ?? "").replace(/^\s*/, "")));
		if (z < 1 || z === ms.length - 1 || !ms.slice(0, z).some((m) => m?.parse?.primary?.tag === "correct")) return;
		const at = items.indexOf(ms[z]);
		if (at > bundle.startIndex && at < bundle.endIndex) { bundle.memberItems = ms.slice(0, z); bundle.endIndex = at; bundle._writerEnded = true; }   // the box closes here too
	}

	static IsQuestionHeading(m) { return this.#questionHeading(m); }

	/** The questions with marked choices among a box's own lines, from line k on (loose_question_run.drop_down). */
	static QuestionRun(members, k) {
		const own = members.map((m) => (m ? { type: m.type, text: m.text, blackAfter: m.blackAfter, parse: m.parse, block: m.block } : { type: "none" }));
		// a word with a hover note inside the question stays in its line, the note beside it
		for (let n = 1; n < own.length; n++) {
			const h = own[n].type === "tag" ? /^\s*\[\s*hover[^\]]*\]\s*\[?([^\[\]]{4,240})\]?\s*$/i.exec(String(own[n].text ?? "")) : null, p = own[n - 1];
			if (!h || p.type !== "black" || /\n/.test(String(own[n].blackAfter ?? "").trim())) continue;
			p.text = String(p.text ?? "").trimEnd() + "\uE0B4" + h[1].trim() + "\uE0B5 " + String(own[n].blackAfter ?? "").trim(); own[n] = { type: "black", text: "" };
		}
		return own[k].type === "black" || own[k].parse?.primary?.tag === "body" || this.#questionHeading(own[k]) ? this.#looseQuestionRun(own, k) : null;
	}

	static #looseQuestionRun(items, i) {
		const c = DataService.Data.EmitTemplates?.interactive_builders?.multiChoiceQuiz?.loose_question_run;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env])) return null;
		const clean = (s) => String(s ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\s+/g, " ").trim();
		const tagOf = (x) => String(x?.parse?.primary?.tag ?? "");
		const apo = DataService.Data.BoundaryBank?._meta?.opener_rule?.answer_pop_out;
		const fbRe = apo?.enabled && !(typeof process !== "undefined" && process.env && process.env[apo.env]) ? new RegExp(apo.tag_pattern, "i") : null;
		const styles = c.styles.map((s) => ({ kind: s.kind, re: new RegExp(s.pattern, "u") }));
		const styleOf = (t) => {
			for (const s of styles) { const m = s.re.exec(t); if (m) return { kind: s.kind, val: s.kind === "number" ? Number(m[1]) : s.kind === "letter" ? m[1].toUpperCase().charCodeAt(0) - 64 : 0, rest: t.slice(m[0].length).trim() }; }
			return null;
		};
		// the lines from item i on, each with its mark; the run stops at the first item that is not a line or a mark
		const L = [];
		const add = (raw, q) => String(raw ?? "").split(/\n/).forEach((r) => { const t = clean(r); if (t) L.push({ t, q, marks: 0 }); });
		const qh = this.#questionHeading(null), headed = this.#questionHeading(items[i]);
		if (items[i].type === "black") add(items[i].text, i);
		else if (headed) add(items[i].blackAfter, i);
		else {
			const own = String(items[i].blackAfter ?? "").split(/\n/).map(clean).filter(Boolean);
			if (own.length !== 1 || !/\?\s*(?:\([^()]*\)\s*)?(?:\*\*)?$/.test(own[0])) return null;
			add(own[0], i);
		}
		if (!L.length) return null;
		let q = i + 1;
		for (; q < items.length && L.length < 400; q++) {
			const x = items[q];
			if (x.consumedBy !== undefined) break;
			if (x.type === "black") { add(x.text, q); continue; }
			if (this.#questionHeading(x)) { add(x.blackAfter, q); continue; }
			if (headed && x.type === "tag" && new RegExp(qh.italics, "i").test(clean(x.text))) { const t = clean(x.blackAfter); if (t) add(/end/i.test(clean(x.text)) ? t : "*" + t + "*", q); continue; }
			// the right choice's own feedback follows its mark (opener_rule.answer_pop_out; env ANSPOPOUT_OFF)
			if (fbRe && x.type === "tag" && fbRe.test(clean(x.text)) && L[L.length - 1] && styleOf(L[L.length - 1].t)?.rest && !L[L.length - 1].marks) {
				const last = L[L.length - 1], [fb, ...rest] = String(x.blackAfter ?? "").split(/\n/);
				last.marks++; last.q = q; last.fb = clean(fb);
				add(rest.join("\n"), q);
				continue;
			}
			if (x.type !== "tag" || tagOf(x) !== "correct" || !new RegExp(c.mark_pattern, "i").test(clean(x.text))) break;
			const after = String(x.blackAfter ?? "").split(/\n/), last = L[L.length - 1], st = last && styleOf(last.t);
			if (clean(after[0])) {
				// a mark typed before its choice: the line above holds only the bullet
				if (!st || st.rest) break;
				last.t += " " + clean(after[0]); last.q = q; last.marks++;
			} else last.marks++;
			last.q = q;
			add(after.slice(1).join("\n"), q);
		}
		if (!L.some((l) => l.marks)) return null;
		for (const l of L) l.s = styleOf(l.t);
		const opens = (k) => !!L[k]?.s && (L[k].s.val === 1 || L[k].s.val === 0) && !!L[k + 1]?.s && L[k + 1].s.kind === L[k].s.kind && (L[k].s.val === 0 || L[k + 1].s.val === 2);
		// line k is a question: nothing but question lines stand between it and the choices that start again
		const most = (headed && qh.max_stem_lines) || (c.max_stem_lines ?? 4), wordy = (headed && qh.max_stem_words) || (c.max_stem_words ?? 80);
		const isStem = (k) => { for (let j = k + 1; j < L.length && j <= k + most; j++) { if (opens(j)) return true; if (L[j].s || L[j].marks) return false; } return false; };
		const words = (t) => t.split(" ").length;
		const questions = []; let end = -1, p = 0, numbered = null;
		while (p < L.length) {
			const stem = []; let k = p;
			while (k < L.length && stem.length < most && !(stem.length && opens(k))) {
				if (L[k].marks || (L[k].s && (stem.length || L[k].s.kind !== "number"))) { k = -1; break; }
				stem.push(L[k++].t);
			}
			if (k < 0 || k >= L.length || !opens(k) || words(stem.join(" ")) > wordy) break;
			const st0 = L[p].s?.kind === "number"; if (numbered === null) numbered = st0;
			const kind = L[k].s.kind, options = []; let want = L[k].s.val;
			if (kind === "bullet" && !/\?\s*(?:\([^()]*\)\s*)?(?:\*\*)?$/.test(stem[stem.length - 1])) break;
			// Word's own numbering may take the first choices and leave the rest typed: «1.», «2.», «c.», «d.»
			const same = (z) => z && (z.kind === kind || (want > 2 && /^(?:number|letter)$/.test(z.kind) && /^(?:number|letter)$/.test(kind)));
			while (k < L.length && same(L[k].s) && L[k].s.val === want) {
				if (options.length >= (c.min_options ?? 2) && numbered && (kind === "number" || (fbRe && L[k].s.kind === "number")) && !L[k].marks && isStem(k)) break;
				options.push({ text: L[k].s.rest, correct: L[k].marks > 0, ...(L[k].fb ? { fb: L[k].fb } : {}) }); k++; if (want) want++;
			}
			const marks = options.filter((o) => o.correct).length;
			if (options.length < (c.min_options ?? 2) || options.length > (c.max_options ?? 8) || !marks || marks === options.length
				|| options.some((o) => !o.text || words(o.text) > (c.max_option_words ?? 40) || /https?:|\[/.test(o.text))) break;
			if (k < L.length && L[k].q === L[k - 1].q && !isStem(k)) break;   // the choice's own paragraph goes on
			questions.push({ stem, options });
			p = k;
			if (k >= L.length || L[k].q !== L[k - 1].q) { end = L[k - 1].q + 1; questions.done = questions.length; }
		}
		if (end < 0 || (questions.done ?? 0) < (c.min_questions ?? 1)) return null;
		// the writer's own words over the quiz: the quiz built in D2L is left off the page; «auto-marked» and «mcqSomeSelected» set the quiz's class
		let seen = 0, said = "";
		for (let b = i - 1; b >= 0 && seen < (c.lookback_tags ?? 4); b--) {
			if (items[b].type !== "tag" || tagOf(items[b]) === "correct") continue;
			seen++;
			const t = clean(items[b].text);
			if (tagOf(items[b]) === "mtkquiz" || new RegExp(c.skip_after_pattern, "i").test(t)) return null;
			said += " " + t;
			if (tagOf(items[b]) === "activity") break;
		}
		// the request itself («[Insert interactive, correct answer in red]», «[mcqSomeSelected]») is answered by the quiz, so it is not printed
		const asks = (x) => x?.type === "tag" && x.consumedBy === undefined && !clean(x.blackAfter) && new RegExp(c.request_pattern, "i").test(clean(x.text));
		let from = i; const asked = [];
		while (from > 0 && asks(items[from - 1])) from--;
		for (let b = from - 1, n = 0; b >= 0 && n < (c.lookback_tags ?? 4) && tagOf(items[b]) !== "activity"; b--, n++) if (asks(items[b]) && new RegExp(c.some_pattern, "i").test(clean(items[b].text))) asked.push(b);
		return { end, from, asked, questions: questions.slice(0, questions.done), auto: new RegExp(c.auto_pattern, "i").test(said), some: new RegExp(c.some_pattern, "i").test(said) };
	}

	/** A «[BOX]» that is one of a tick list's choices is no alert box: it goes back to its old reading (tag_promote's choice_guard;
	 *  env LONEBOX_OFF). */
	static #choiceBoxes(items) {
		const g = (DataService.Data.TagLexicon?._meta?.tag_promote?.rules ?? []).find((r) => r.choice_guard)?.choice_guard;
		const box = (x) => x?.type === "tag" && x.parse?.primary?.promotedFrom ? x.parse.primary : null;
		if (!g || !items.some(box)) return;
		const ask = new RegExp(g.pattern, "i"), back = new Set();
		items.forEach((x, k) => {
			if (!box(x)) return;
			const line = items.slice(Math.max(0, k - 4), k + 5).filter((y) => y !== x && box(y) && y.block && y.block === x.block).length;
			const above = items.slice(Math.max(0, k - g.reach), k).some((y) => back.has(y) || (y.type === "tag" && !box(y) && ask.test(String(y.text ?? ""))));
			if (line || above) back.add(x);
		});
		for (const x of back) { const p = x.parse.primary; Object.assign(p, p.promotedFrom); delete p.promotedFrom; x.parse.promoted = null; }
	}

	/** A table that is a set of flip cards with no tag over it: exactly two rows, the first cell of each a red «Front» / «Back», every other cell filled. */
	static #faceTable(it) {
		const c = DataService.Data.EmitTemplates?.interactive_builders?.flipCard?.face_table;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "FLIPFACETBL_OFF"])) return false;
		const rows = it.block?.rows ?? [];
		if (rows.length !== 2 || rows[0].length !== rows[1].length || rows[0].length < (c.min_cards ?? 2) + 1) return false;
		return new RegExp(c.front_cell_pattern, "iu").test(String(rows[0][0])) && new RegExp(c.back_cell_pattern, "iu").test(String(rows[1][0]))
			&& rows.every((r) => r.slice(1).every((x) => String(x ?? "").trim()));
	}

	/**
	 * A SET OF FLIP CARDS TYPED AS LINES (data interactive_builders.flipCard.face_run; env FACERUN_OFF): «[Front text] Newspapers»,
	 * «[Front image] …», «[Back] Printed newspapers …», or «[card 2 front caption]» / «[card 2 back text]». A front line after a
	 * back opens the next card; plain lines after a back are the back's; anything else ends the set. The last back keeps no more
	 * plain lines than the longest back before it unless the writer closed the set.
	 * Returns { end, cards: [{ title, img, back: [line] }], notes } or null.
	 */
	static #faceRun(items, i) {
		const c = DataService.Data.EmitTemplates?.interactive_builders?.flipCard?.face_run;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "FACERUN_OFF"])) return null;
		const clean = (s) => String(s ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/[ \t]+/g, " ").trim();
		const faceRe = new RegExp(c.face_pattern, "i"), endRe = new RegExp(c.end_pattern, "i"), capRe = new RegExp(c.caption_pattern, "i"), inRe = new RegExp(c.inline_pattern, "i");
		const faceOf = (x) => { const m = x?.type === "tag" ? faceRe.exec(clean(x.text)) : null; return m ? { n: m[1] ?? null, face: m[2].toLowerCase() } : null; };
		if (faceOf(items[i])?.face !== "front") return null;
		const cards = [], notes = []; let cur = null, face = null, k = i, closed = false;
		const lines = (s) => String(s ?? "").split(/\n/).map(clean).filter(Boolean);
		for (; k < items.length; k++) {
			const x = items[k], tag = String(x?.parse?.primary?.tag ?? ""), f = faceOf(x);
			if (x.consumedBy !== undefined || x.type === "table") break;
			if (f) {
				if (f.face === "front" && (!cur || cur.back.length || (f.n && cur.n && f.n !== cur.n))) { cur = { n: f.n, title: [], img: "", back: [], at: k }; cards.push(cur); }
				if (!cur) break;
				face = f.face;
				if (f.face === "front" && tag === "image") {
					const link = (x.block?.links ?? []).find((l) => /istock|\.(?:jpe?g|png|webp)\b/i.test(String(l?.target ?? "")));
					cur.img += " " + clean(x.blackAfter) + (link && !/https?:/i.test(String(x.blackAfter)) ? " " + link.target : "");
				} else if (f.face === "front") cur.title.push(...lines(x.blackAfter)); else { cur.back.push(...lines(x.blackAfter)); cur.backEnd = k + 1; }
				continue;
			}
			if (x.type === "tag" && endRe.test(clean(x.text))) { k++; closed = true; break; }
			if (!cur) break;
			if (x.type === "black") { if (face === "back") { cur.back.push(...lines(x.text)); cur.backEnd ??= k; } else cur.title.push(...lines(x.text)); continue; }
			// a line typed under a formatting request («[Highlight] A geyser erupts …») is the face's own line
			if (x.type === "tag" && inRe.test(clean(x.text)) && lines(x.blackAfter).length) { (face === "back" ? cur.back : cur.title).push(...lines(x.blackAfter)); continue; }
			if (face === "front" && capRe.test(clean(x.text))) { cur.title.push(...lines(x.blackAfter)); continue; }
			// the developer's red note beside a card, and a recording asked for on a back, are kept for the developer under the cards
			if (x.type === "tag" && !tag) { notes.push(clean(x.text)); if (clean(x.blackAfter)) break; continue; }
			if (face === "back" && tag === "audio" && clean(x.blackAfter)) { notes.push(clean(x.text) + " " + clean(x.blackAfter)); cur.back.push(...lines(x.blackAfter)); continue; }
			break;
		}
		if (cards.length < (c.min_cards ?? 2) || cards.some((d) => (!d.title.length && !d.img.trim()) || !d.back.length)) return null;
		if (cards.some((d) => d.title.join(" ").split(" ").length > (c.max_front_words ?? 30) || d.title.concat(d.back).some((t) => /\[|https?:/.test(t)))) return null;
		let end = k;
		const last = cards[cards.length - 1], most = Math.max(...cards.slice(0, -1).map((d) => d.back.length));
		if (!closed && last.back.length > most && last.backEnd !== undefined) {
			// the lines past the longest back are the page's own
			let own = lines(items[last.backEnd - 1]?.blackAfter).length, e = last.backEnd;
			while (e < end && own < most) { own += items[e].type === "black" ? lines(items[e].text).length : 0; e++; }
			last.back = last.back.slice(0, own); end = e;
		}
		return { end, cards: cards.map((d) => ({ title: d.title, img: d.img.trim(), back: d.back })), notes };
	}

	static #freeQuestionRun(items, i, fr) {
		const clean = (s) => String(s ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\s+/g, " ").trim();
		const stemRe = new RegExp(fr.stem_pattern ?? "^\\s*(\\*\\*)?\\s*(?:(\\d{1,2})[.)]\\s*)?(\\S.*?)\\s*(?:\\*\\*)?\\s*$", "i");
		const optRe = new RegExp(fr.option_pattern ?? "^\\s*[A-Za-z][.)]\\s+(?=\\S)");
		const markRe = new RegExp(fr.black_mark_pattern ?? "\\s*\\[\\s*correct(?:\\s+answers?)?\\s*\\]\\s*$", "i");
		const minO = fr.min_options ?? 2, maxO = fr.max_options ?? 6, maxW = fr.max_stem_words ?? 40;
		// the questions under an [MTK quiz …] marker are the quiz's own content, which the page omits (KB constraint 65 — the
		// quiz is built in D2L and the shell keeps only the button): a run whose nearest preceding tags include that marker
		// is never read. Data free_body_run.skip_after_tags / skip_after_pattern / skip_lookback_tags.
		{
			const skipTags = new Set(fr.skip_after_tags ?? ["mtkquiz"]);
			const skipRe = fr.skip_after_pattern ? new RegExp(fr.skip_after_pattern, "i") : null;
			let seen = 0;
			for (let b = i - 1; b >= 0 && seen < (fr.skip_lookback_tags ?? 3); b--) {
				const x = items[b];
				if (x.type !== "tag") continue;
				if (String(x.parse?.primary?.tag ?? "") === "correct") continue;   // the earlier questions' marks are not structure
				seen++;
				if (skipTags.has(String(x.parse?.primary?.tag ?? "")) || (skipRe && skipRe.test(clean(x.text)))) return -1;
			}
		}
		// the writer soft-breaks a question into ONE paragraph («1. The crew lifted the anchor.⏎A. Active [Correct answer]⏎B.
		// Passive»), and the red mark splits it into a multi-line black item, the mark's tag item and the rest of the options
		// in the tag's trailing text — so the run is walked LINE by line across items, and ends at an item boundary
		let cur = null, complete = 0, end = -1;
		const done = () => cur && cur.options >= minO && cur.options <= maxO && cur.marks === 1;
		const takeLine = (raw) => {
			const t = clean(raw);
			if (!t) return true;
			if (optRe.test(t)) {
				if (!cur) return false;                                    // an option with no question before it
				cur.options++;
				if (markRe.test(t)) cur.marks++;
				return cur.marks <= 1 && cur.options <= maxO;
			}
			if (!stemRe.test(t) || t.split(" ").length > maxW) return false;
			if (cur && !done()) return false;                             // the question before it never completed
			if (cur) complete++;
			cur = { options: 0, marks: 0 };
			return true;
		};
		for (let q = i; q < items.length; q++) {
			const x = items[q];
			if (x.consumedBy !== undefined) break;
			let ok;
			if (x.type === "black") ok = String(x.text ?? "").split(/\n/).every(takeLine);
			else if (x.type === "tag" && x.parse?.primary?.tag === "correct") {
				// the mark TRAILS the option typed before it; the options soft-broken after it are the question's next lines
				const after = String(x.blackAfter ?? "").split(/\n/);
				ok = !!cur && cur.options > 0 && cur.marks === 0 && !clean(after[0]);
				if (ok) { cur.marks++; ok = after.slice(1).every(takeLine); }
			} else ok = false;
			if (!ok) break;
			if (done()) end = q + 1;                                      // a complete question ends at this item's boundary
		}
		return (end > i && (complete > 0 || done())) ? end : -1;
	}

	static #isTickGrid(block) {
		const tk = DataService.Data.BoundaryBank?._meta?.member_rule?.marked_columns_table?.ticks;
		if (!tk?.enabled || (typeof process !== "undefined" && process.env && process.env[tk.env]) || (block?.rows?.length ?? 0) <= tk.min_rows) return null;
		const at = block.rows.slice(1).map((r) => r.map((c, j) => (new RegExp(tk.tick, "u").test(String(c ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, " ").trim()) ? j : -1)).filter((j) => j >= 0));
		return at.every((r) => r.length === 1) && new Set(at.map((r) => r[0])).size === 2 ? { canonTag: tk.canon, type: tk.type } : null;
	};

	/** The interactive a table opens by itself, or null. */
	static #interactiveInTable(block, normaliser, noRelease = false) {
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		const spans = [];
		const released = noRelease ? null : InteractiveScanner.#inlineHoverSpans(block);
		let k = -1;
		for (const m of (block.text ?? "").matchAll(RED)) {
			k++;
			const parse = normaliser.Parse(m[1]);
			if (parse.primary?.directive === "INTERACTIVE"
				&& !(released && released[k] && this.#widgetTypeFor(parse.primary.tag, parse.primary.alias, normaliser) === "infoTrigger")
) {
				return {
					canonTag: parse.primary.tag,
					type: this.#widgetTypeFor(parse.primary.tag, parse.primary.alias, normaliser),
				};
			}
			spans.push(m[1]);
		}
		// ORPHAN FACE TABLE. A free-body table with NO invocation of its own, whose cells still
		// carry flipCard FACE tags (BOTH [front] AND [back], per the data's require list), is
		// orphan flip-card data: the finished page builds a flipCard from it, but without this
		// check the raw <table> with its literal [Front]/[Back]/[Image] tags would leak straight
		// into the output as visible text. Capture it as a flipCard bundle instead — the builder
		// declines this un-paired table form, so it renders as an honest placeholder with the
		// [tag] data INSIDE it (a developer reference, not a learner-facing leak), and the page
		// gets a WIDGET marker matching the finished page's shape. The CALL SITE only reaches here
		// for a table with consumedBy===undefined, so a face table already captured by a
		// [flipCard]/[Embedded] bundle is never touched twice. Data member_rule.face_table_capture;
		// env FACETABLE_OFF.
		// a table whose top cells are all labelled as tabs, card faces or click-drop titles IS that interactive (member_rule.marked_columns_table; env TBLMARKS_OFF)
		const mct = DataService.Data.BoundaryBank?._meta?.member_rule?.marked_columns_table;
		if (mct?.enabled && !(typeof process !== "undefined" && process.env && process.env[mct.env])) {
			const tick = this.#isTickGrid(block);
			if (tick) return tick;
			const top = (block.rows?.[0] ?? []).map((c) => String(c ?? "").replace(/\u{1f534}|\[\/?RED TEXT\]/gu, " ").trim()).filter(Boolean);
			const rule = (mct.rules ?? []).find((r) => top.length >= r.min_columns && top.every((c) => new RegExp(r.lead, "i").test(c) && (!r.needs || new RegExp(r.needs, "i").test(c))));
			if (rule) return { canonTag: rule.canon, type: rule.type };
		}
		const ftc = DataService.Data.BoundaryBank?._meta?.member_rule?.face_table_capture;
		if (ftc && ftc.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.FACETABLE_OFF)) {
			const joined = spans.join(" ");
			const need = ftc.require ?? ["front", "back"];
			if (need.every((t) => new RegExp("\\[\\s*" + t + "\\b", "i").test(joined))) {
				const wtype = ftc.widget_type ?? "flipCard";
				return { canonTag: wtype, type: wtype };
			}
		}
		return null;
	};

	/**
	 * The type of the FIRST DIRECT interactive invocation in a table's cells — the "direct"
	 * half of #interactiveInTable, WITHOUT that method's looser ORPHAN FACE TABLE inference, so
	 * this fires only on a literal [speechbubble]/[flipcard]/[tabs] invocation actually present
	 * in a cell, never on an orphan face/data table that merely looks like one.
	 *
	 * @returns {string|null} widget type, or null
	 */
	static #tableDirectInvocation(block, normaliser) {
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		for (const m of (block.text ?? "").matchAll(RED)) {
			const parse = normaliser.Parse(m[1]);
			if (parse.primary?.directive === "INTERACTIVE") {
				return this.#widgetTypeFor(parse.primary.tag, parse.primary.alias, normaliser);
			}
		}
		return null;
	};

	/**
	 * The widget a table IS when it holds one non-empty cell whose first red run invokes an interactive.
	 *
	 * @returns {string|null} widget type, or null
	 */
	static #oneCellWidgetTable(block, normaliser) {
		const cells = (Array.isArray(block?.rows) ? block.rows : []).flatMap((row) => (Array.isArray(row) ? row : []))
			.map((c) => String(c ?? "").trim()).filter(Boolean);
		if (cells.length !== 1) return null;
		const m = /^\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/u.exec(cells[0]);
		if (!m) return null;
		const parse = normaliser.Parse(m[1]);
		if (parse.primary?.directive === "INTERACTIVE") return this.#widgetTypeFor(parse.primary.tag, parse.primary.alias, normaliser);
		// a persona's own header («[Persona box]») opens a persona too (member_rule.widget_table_terminates.persona_headers; env PERSONATBLEND_OFF)
		const ph = DataService.Data.BoundaryBank?._meta?.member_rule?.widget_table_terminates?.persona_headers;
		if (ph && ph.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[ph.env ?? "PERSONATBLEND_OFF"])) {
			const heads = DataService.Data.EmitTemplates?.interactive_builders?.pathwaysPersona?.header_patterns ?? [];
			if (heads.some((h) => new RegExp(h, "i").test(m[1].trim()))) return ph.widget_type ?? "pathwaysPersona";
		}
		return null;
	};

	/** True when nothing but writer's notes and empty lines lies between item `from` and the section's end: the page's last
	 *  item, or a tag listed in cfg.section_end_tags (data closing_dropbox_button_ends_capture). */
	static #onlyProseToSectionEnd(items, from, cfg) {
		const list = new RegExp(cfg.answer_line_pattern, "im");
		for (let k = from; k < items.length; k++) {
			const x = items[k];
			if (x.type === "black") { if (list.test(String(x.text ?? ""))) return false; continue; }
			if (x.type !== "tag") return false;
			const p = x.parse?.primary;
			if (!p || x.parse?.class === "instruction" || p.directive === "INSTRUCTION") continue;
			if ((cfg.section_end_directives ?? []).includes(p.directive) || (cfg.section_end_tags ?? []).includes(p.tag)) return true;
			if (!(cfg.prose_tags ?? []).includes(p.tag) || list.test(String(x.blackAfter ?? ""))) return false;
		}
		return true;
	}

	/** The lesson's next section, typed after an activity's last task with no end tag: from the first [Body] line or heading after that task's
	 *  table, when a heading stands in it and no other widget is asked for. */
	static SplitTail(bundle) {
		const M = bundle.memberItems ?? [], tag = (m) => m?.parse?.primary?.tag ?? "", last = M.findLastIndex((m) => m?.type === "tag" && m.parse?.primary?.directive === "INTERACTIVE");
		const headed = (m) => (m?.type === "tag" ? /^h[2-5]$/.test(tag(m)) : m?.type === "table" && /^\s*\u{1f534}\[RED TEXT\]\s*\[\s*h[2-5]\s*\]/iu.test(String((m.block?.rows ?? []).flat().map((c) => (typeof c === "string" ? c : c?.text ?? "")).find((c) => c.trim()) ?? "")));
		if (last < 0) return null;
		const t = M.findIndex((m, i) => i > last && m?.type === "table"), k = t < 0 ? -1 : M.findIndex((m, i) => i > t && m && (headed(m) || (m.type === "tag" && tag(m) === "body")));
		const tail = k < 0 ? [] : M.slice(k);
		return tail.some(headed) && !tail.some((m) => m?.type === "nested" || tag(m) === "end activity") ? tail : null;
	}

	/** A BOX THAT IS ONLY A TABLE TO READ: no word of the writer's asks for a task, in the box or over it (box_plain.table_to_read; env TABLEASPAGE_OFF). */
	static #onlyATable(bundle, c) {
		if (!c?.enabled || (typeof process !== "undefined" && process.env && process.env[c.env]) || !(c.types.includes(bundle.type) || (c.shown_as_table ?? []).some((x) => x.type === bundle.type))) return null;
		const src = [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])].filter((m, i, a) => m && a.indexOf(m) === i), re = (k) => new RegExp(c[k], "iu");
		if (!src.some((m) => m.type === "table") || src.some((m) => !["table", "tag", "black"].includes(m.type))) return null;
		const RED = /\u{1f534}?\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}?/gu, str = (x) => String(typeof x === "string" ? x : x?.text ?? ""), red = [], black = [], cells = [];
		for (const m of src) {
			const all = m.type === "table" ? ((m.block ?? m).rows ?? []).flat().map(str) : [str(m)];
			for (const t of all) { for (const r of t.matchAll(RED)) red.push(r[1]); const b = t.replace(RED, " "); if (m.type === "tag") { if (!/\[RED TEXT\]/.test(t)) red.push(t); black.push(String(m.blackAfter ?? "").replace(RED, " ")); } else black.push(b); if (m.type === "table") cells.push(b); }
		}
		const n = (t) => t.replace(/https?:\S+/g, " ").split(/\s+/).filter((x) => /\p{L}{2}/u.test(x)).length, said = black.join("\n");
		const free = (c.shown_as_table ?? []).filter((x) => x.type === bundle.type && new RegExp(x.needs, "iu").test(said)).map((x) => new RegExp(x.request, "iu"));   // «[insert slider]» over steps typed «First … Then …»
		if (!c.types.includes(bundle.type) && !red.some((r) => free.some((f) => f.test(r)))) return null;
		if (red.some((r) => !free.some((f) => f.test(r)) && re("task").test(r.replace(/\[?\s*(?:interactive\s+)?activity\W*(?:embedded|interactive)?/giu, " "))) || re("refuse").test(said) || n(said) < c.min_words) return null;
		// a list of short cells under a line that asks the learner to do something with it is that task's own list
		const items = bundle.page?.items ?? [], lead = []; for (let i = (bundle.startIndex ?? 0) - 1, k = 0; i >= 0 && k < 8; i--, k++) { const it = items[i]; if (!it) break; lead.push(str(it) + " " + String(it.blackAfter ?? "")); if (it.type === "tag" && /^(?:activity|h[1-5])$/.test(it.parse?.primary?.tag ?? "")) break; }
		const first = Math.min(...src.map((m) => items.indexOf(m)).filter((i) => i >= 0), bundle.endIndex ?? 0), asks = (r) => re("task").test(r.replace(/\[?\s*(?:interactive\s+)?activity\W*(?:embedded|interactive)?/giu, " "));
		const within = items.slice(bundle.startIndex ?? 0, first + 1).filter((m) => m && !src.includes(m) && (m.type === "tag" || m.type === "black"));
		if (within.some((m) => m.type === "tag" && asks(str(m)))) return null;
		// an answer typed in red as the whole of its cell
		if (src.some((m) => m.type === "table" && ((m.block ?? m).rows ?? []).slice(1).flat().some((x) => /\[RED TEXT\]/.test(str(x)) && !/\p{L}/u.test(str(x).replace(RED, " ")) && [...str(x).matchAll(RED)].every((r) => /\p{L}/u.test(r[1]) && !/[\[\]]/.test(r[1]))))) return null;
		lead.push(...within.map((m) => str(m) + " " + (m.blackAfter ?? "")));
		if (c.types.includes(bundle.type) && Math.max(...cells.map(n)) < c.long_cell && re("asked").test(lead.join("\n") + " " + String(bundle.headingText ?? "") + " " + src.filter((m) => m.type !== "table").map((m) => str(m) + " " + (m.blackAfter ?? "")).join(" "))) return null;
		for (const m of src) if (m.type === "tag") void m.text;
		// two columns of steps, «First …» beside «Then …»
		const steps = c.steps && src.filter((m) => m.type === "table" && (() => { const r = ((m.block ?? m).rows ?? []).filter((x) => x.length === 2 && x.every((y) => /\p{L}/u.test(str(y)))); return r.length > 1 && r.every((x) => new RegExp(c.steps.first, "iu").test(str(x[0])) && new RegExp(c.steps.then, "iu").test(str(x[1]))); })());
		return src.map((m) => (steps?.includes(m) ? { ...m, _steps: c.steps } : m)).filter((m) => !(m.type === "tag" && ((m.parse?.primary?.directive === "INTERACTIVE" && !String(m.blackAfter ?? "").trim()) || (m.parse?.primary?.tag === "activity" && !String(m.blackAfter ?? "").trim())))).map((m) => (m.type === "tag" && m.parse?.primary?.tag === "activity" ? { ...m, text: "[H3]", parse: { class: "tag", remainders: [], tags: [{ tag: "h3", directive: "ELEMENT" }], primary: { tag: "h3", directive: "ELEMENT" } } } : m));   // the activity's own line is its heading
	}

	/** A BOX THAT ASKS FOR NOTHING: a request that only names where its words stood («[Text for the dropdown]»), with plain lines after it (_numbered_panels.box_plain; env NOASKBOX_OFF). */
	static PlainBox(bundle, c) {
		const readable = InteractiveScanner.#onlyATable(bundle, c?.table_to_read);
		if (readable) return readable;
		if (!c?.enabled || (typeof process !== "undefined" && process.env && process.env[c.env]) || !c.openers[bundle.type] || (bundle.extraTypes ?? []).some((x) => x !== bundle.type)) return null;
		const src = [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])].filter((m, i, a) => m && a.indexOf(m) === i), says = (m) => String(m.text ?? "").replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, "").trim();
		const at = src.findIndex((m) => m.type === "tag" && m.parse?.primary?.directive === "INTERACTIVE"), op = src[at];
		if (!op || !new RegExp(c.openers[bundle.type], "i").test(says(op))) return null;
		const rest = src.filter((m) => m !== op), tags = new Set(c.tags);
		if (rest.some((m) => m.type !== "black" && !(m.type === "tag" && (tags.has(m.parse?.primary?.tag ?? "") || (!m.parse?.primary && !String(m.blackAfter ?? "").trim()))))) return null;
		const text = [op.blackAfter ?? "", ...rest.map((m) => (m.type === "black" ? m.text : says(m) + " " + (m.blackAfter ?? "")))].join("\n");
		if (new RegExp(c.refuse, "iu").test(text) || text.split(/\s+/).filter((x) => /[\p{L}]/u.test(x)).length < c.min_words) return null;
		const lead = String(op.blackAfter ?? "").trim(), as = (t) => ({ ...op, text: "[body]", blackAfter: t, parse: { class: "tag", remainders: [], tags: [{ tag: "body", directive: "ELEMENT" }], primary: { tag: "body", directive: "ELEMENT" } } });
		void op.text;
		return src.flatMap((m) => (m === op ? (lead ? [as(lead)] : []) : [m]));
	}

	/** A BOX THAT HOLDS PAGE TEXT BESIDE ITS TASKS, as a list of page items and sub-boxes (_numbered_panels.box_split; env BOXSPLIT_OFF).
	 *  Each task starts at its own tag or at a table that carries one, and ends at the page's next [body] text or heading. */
	static SplitBox(bundle, run, normaliser, c) {
		if (bundle._mtkShell) return null;   // the school's own quiz already has its button
		// …and so has one whose own lines ask for the button again
		if (bundle._mtkLead && [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])].some((m) => /\[\s*button[^\]]*\][^\n\/]{0,40}\bquiz\b|\[\s*button[^\]]{0,40}\bquiz\b/iu.test((m?.type === "table" ? (m.block?.rows ?? []).flat().map((x) => (typeof x === "string" ? x : x?.text ?? "")).join("\n") : `${m?.text ?? ""} ${m?.blackAfter ?? ""}`).replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, " ")))) return null;
		// «[activity] 5A»: the box shows its number itself
		const own = (m) => m.type === "tag" && m.parse?.primary?.tag === "activity" && /^\W*(?:activity\s*)?\d{1,2}[A-Z]\W*$/i.test(String(m.blackAfter ?? ""));
		const src = [...(bundle.openerItems ?? []), ...(bundle.memberItems ?? [])].filter((m, i, a) => m && a.indexOf(m) === i && !own(m)), re = (k) => new RegExp(c[k], "iu");
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu, words = (t) => String(t).replace(/https?:\S+/g, " ").split(/\s+/).filter((x) => /[\p{L}\p{N}]/u.test(x)).length;
		const str = (x) => String(typeof x === "string" ? x : x?.text ?? ""), bare = (x) => str(x).replace(RED, " "), says = (m) => String(m.text ?? "").replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, "").trim();
		const out = []; let cur = null, plain = 0, subs = 0, named = 0, grids = 0;
		const text = src.map((m) => (m.type === "table" ? (m.block?.rows ?? []).flat().map(bare).join("\n") : m.type === "nested" ? "" : String(m.type === "tag" ? says(m) + "\n" + (m.blackAfter ?? "") : m.text ?? ""))).join("\n");
		if (re("answers").test(text)) return null;   // the answers of a task nobody named are not the learner's to read
		if (c.filled_gap && src.some((m) => m.type === "black" && re("filled_gap").test(String(m.text ?? "")))) return null;   // «There are ___6___ left»: a gap with its answer typed in it
		if (c.journal_sheet && src.some((m) => m.type === "tag" && !m.parse?.primary && re("journal_sheet").test(says(m)))) return null;   // the sheet of the learner's journal, typed under the task
		if (c.quiz_content && re("quiz_content").test(src.map((m) => (m.type === "tag" ? says(m) : "")).join(" "))) return null;
		if (c.quiz_answer && src.some((m) => m.type === "tag" && re("quiz_answer").test(says(m)))) return null;   // the school's own quiz: each question has its own answer box, and they stay together
		if (c.quiz_sheet && src.some((m) => m.type === "black" && re("quiz_sheet").test(String(m.text ?? "")))) return null;   // the quiz's own box to write in
		// two tasks of one kind, each under its own request and with its own table; the lines between them lead into the second (two_tasks.same_kind)
		const sk = c.two?.same_kind, same = !!sk?.enabled && !(typeof process !== "undefined" && process.env && process.env[sk.env]) && !src.some((m) => m.type === "tag" && new RegExp(sk.whole, "i").test(says(m))), isAsk = (m) => m.type === "tag" && m.parse?.primary?.directive === "INTERACTIVE" && !new RegExp(sk.not, "i").test(says(m));
		const tasked = (m) => { const k = src.indexOf(m); return same && !!cur?.tables.length && src.some((x, i) => i > k && isAsk(x) && src.slice(i + 1).some((y) => y.type === "table")); };
		const start = (type, canon) => {
			cur = { type, canonTag: canon, modifier: null, activityId: bundle.activityId ?? null, headingText: bundle.headingText ?? "", openerItems: [], memberItems: [], tables: [], instructions: [], media: [], redFlags: [], positionContext: bundle.positionContext, startIndex: bundle.startIndex, endIndex: bundle.endIndex, nested: true };
			out.push({ type: "nested", nestedBundle: cur }); subs++; if (type !== "unclassified") named++;
		};
		const feed = (m) => { this.#collectMember(cur, m, run); if (m.type === "table") cur.tables.push(m.block); };
		const lq = c.two?.line_quiz, lineQuiz = (b) => !!lq && !(typeof process !== "undefined" && process.env && process.env[lq.env]) && b.memberItems.filter((x) => x.type === "tag" && new RegExp(lq.key, "i").test(says(x))).length >= lq.min;
		const page = (m, n = 0) => { cur = null; plain += n; out.push(m); };
		// an empty table whose heads are the places of the drag-and-drop asked for right under it goes with it
		const heads = (type) => { const l = out.at(-1), r = l?._page ? l.block?.rows ?? [] : []; if (c.filled_gap && type === "dragAndDrop" && r.length > 1 && r[0].length > 1 && r.slice(1).flat().every((x) => !str(x).trim())) { out.pop(); return l; } return null; };
		const asks = (t) => { const p = normaliser.Parse(t); return p.primary?.directive === "INTERACTIVE" && !/^[_\W]*$/.test(t) ? { type: this.#widgetTypeFor(p.primary.tag, p.primary.alias, normaliser), tag: p.primary.tag } : null; };
		const cut = (b, from, to) => { const x = { ...b }; for (const k of Object.keys(x)) if (Array.isArray(x[k]) && x[k].length === b.rows.length) x[k] = x[k].slice(from, to); x.text = x.rows.map((r) => r.map(str).join(" ║ ")).join("\n"); return x; };
		// a pop-up whose whole content is one linked page, document or video is complete: what follows it is the next task's (two_tasks.linked_popup; env LINKEDPOPUP_OFF)
		const lp = c.two?.linked_popup, lpOn = !!lp?.enabled && !(typeof process !== "undefined" && process.env && process.env[lp.env]);
		const linked = (b) => { if (!lpOn || b?.type !== "modal" || b.tables.length) return false; const t = (b.memberItems ?? []).map((m) => `${m.type === "tag" ? m.blackAfter ?? "" : m.text ?? ""}`).join("\n"), u = new Set((t.match(/https?:\/\/[^\s\]]+/g) ?? [])); return u.size === 1 && words(t.replace(/\[LINK:[^\]]*\]/g, " ")) <= lp.max_words && !(b.memberItems ?? []).some((m) => m.type === "nested"); }, linkedPop = () => linked(cur);
		for (const m of src) {
			if (m.type === "nested") { cur = null; out.push(m); subs++; continue; }
			if (m.type === "table") {
				const b = m.block ?? m, rows = b.rows ?? []; if (!rows.length) return null;
				// a question typed over a row of its choices
				const opts = rows.flat().filter((x) => /[\p{L}\p{N}]/u.test(bare(x))), q = out.findLastIndex((x) => x.type !== "black" && x.parse?.primary?.tag !== "correct") + 1, held = out.slice(q);
				if ((!cur || cur._choices) && opts.length >= 3 && opts.length <= 6 && rows.length <= 2 && !rows.flat().some((x) => /https?:/.test(str(x)) || words(bare(x)) > 40)) {
					let k = held.findLastIndex((x) => x.type === "black" && /^\s*(?:\*\*)?\d{1,2}[.)]\s/.test(String(x.text ?? ""))); if (k < 0) k = held.findLastIndex((x) => x.type === "black" && /\?\W*$/.test(String(x.text ?? "")));
					const lit = !held.length && rows.length === 1 && (b.cellMarks?.[0] ?? []).some((x) => (x ?? []).some((y) => y?.kind === "hl"));
					if (lit && !cur && c.filled_gap && m === src[0]) return null;   // its question was left on the page: the quiz would open with bare choices
					if (lit && !cur) { start("multiChoiceQuiz", "mcq"); cur._choices = true; feed(m); cur = null; continue; }
					if (k >= 0) {
						const stem = held.slice(k); out.splice(q + k); const last = out.at(-1)?.nestedBundle;
						if (last?._choices) cur = last; else { start("multiChoiceQuiz", "mcq"); cur._choices = true; }
						for (const x of stem) if (x.type === "black") feed(x);
						feed(m); cur = null; continue;
					}
				}
				// a table that opens with its own [Activity] is the next task, not more of the one before it
				const next = c.two && cur?.tables.length && /^\s*\u{1f534}\[RED TEXT\]\s*\[\s*activity/iu.test(str(rows[0][0])) ? rows.flat().flatMap((x) => [...str(x).matchAll(RED)].map((y) => asks(y[1])).filter(Boolean)).find((x) => x.type !== cur.type) : null;
				if (next) { start(next.type, next.tag); feed(m); continue; }
				if (cur) { feed(m); continue; }
				if (c.quiz_answer && rows.length === 1 && rows[0].length > 1 && !rows[0].some((x) => /[\p{L}\p{N}_]/u.test(str(x)))) continue;   // a row of pasted pictures alone, whose address stands under it
				const mark = rows.map((r) => /^\s*\u{1f534}\[RED TEXT\]\W*(accordion|tab)\s*\d+\W/iu.exec(str(r[0]) + " ")?.[1].toLowerCase());
				if (mark[0] && mark.every((x) => x === mark[0])) { start(mark[0] === "tab" ? "tabs" : "accordion", mark[0] === "tab" ? "tabs" : "accordion"); feed(m); cur = null; continue; }
				const reds = rows.map((r) => r.flatMap((x) => [...str(x).matchAll(RED)].map((y) => asks(y[1])).filter(Boolean))), lone = rows.map((r, k) => reds[k].length && r.filter((x) => /[\p{L}\p{N}]/u.test(str(x))).length === 1);
				if (!reds.some((x) => x.length)) {
					if (re("undone").test(rows.flat().flatMap((x) => [...str(x).matchAll(RED)].map((y) => y[1])).join(" "))) return null;
					// a story beside its picture, a table of three or more columns or many rows, or the help over a writing task is the page's; any other is a task with no name
					const story = rows.length <= c.story_rows && rows.every((r) => r.length <= 2) && (re("picture").test(rows.flat().map(str).join(" ")) || rows.flat().length === 1);
					// crosses or ticks down its columns are a sorting task's answers
					if (rows.flat().filter((x) => /^\s*[x✓✔✅]\ufe0f?\s*$/iu.test(c.filled_gap ? str(x).replace(RED, "$1") : bare(x))).length > 2) return null;
					if (!story && !(rows.some((r) => r.length > 2) && rows.length > 1 && rows[0].every((x) => words(bare(x)) < 6)) && rows.length < 10 && !re("writing").test(text)) { start("unclassified", "interactive"); feed(m); cur = null; continue; }
					if (!story) grids++;
					page({ ...m, _page: true }, words(rows.flat().map(bare).join(" "))); continue;
				}
				// a row that asks for a task stands over that task's own rows
				const at = lone.map((x, k) => (x ? k : -1)).filter((k) => k >= 0);
				if (at.length > 1 && at[0] === 0 && at.every((k, i) => (at[i + 1] ?? rows.length) > k + 1)) {
					for (const [i, k] of at.entries()) { start(reds[k][0].type, reds[k][0].tag); feed({ ...m, block: cut(b, k, at[i + 1] ?? rows.length) }); cur = null; }
					continue;
				}
				start(reds.flat()[0].type, reds.flat()[0].tag); feed(m); cur = null; continue;
			}
			if (m.type === "black") {
				// a question typed under its first empty [Checkbox] stands over the choices
				const no = /^\s*(?:\*\*)?\d{1,2}[.)]\s+\p{L}/u.test(String(m.text ?? ""));
				if (cur?.type === "selectionBox" && no && !cur.tables.length) { if (cur.memberItems.length === 1 && !String(cur.memberItems[0].blackAfter ?? "").trim()) { out.pop(); subs--; } page(m, words(m.text)); continue; }
				if (cur && !(tasked(m) && words(m.text))) feed(m); else page(m, words(m.text)); continue;
			}
			if (m.type !== "tag") return null;
			const p = m.parse?.primary, t = says(m);
			if (re("ends").test(t)) { cur = null; if (String(m.blackAfter ?? "").trim()) page({ type: "black", text: m.blackAfter }, words(m.blackAfter)); continue; }
			if (p?.directive === "INTERACTIVE") {
				// words to be put in order by dragging are an ordering task, never pairs
				const kind = this.#widgetTypeFor(p.tag, p.alias, normaliser), type = kind === "dragAndDrop" && re("order").test(t) ? "reorder" : kind;
				// the question typed over a drop-down menu goes with it
				if (type === "dropDown" && !cur && out.at(-1)?.type === "black" && /\?\W*$/.test(String(out.at(-1).text ?? ""))) { const q = out.pop(); start(type, p.tag); feed(q); feed(m); continue; }
				if (linkedPop() && type !== "modal") { start(type, p.tag); feed(m); continue; }
				if (cur && ((cur.type === type && !(same && isAsk(m) && cur.tables.length && src.slice(src.indexOf(m) + 1).some((y) => y.type === "table"))) || (cur.tables.length <= (cur._places ? 1 : 0) && !(c.two && cur.type === "multiChoiceQuiz" && type !== cur.type && lineQuiz(cur))))) { feed(m); continue; }
				const places = heads(type);   // (a quiz typed as lines is whole once its right answers are marked: SCBI401 7B)
				start(type, p.tag); feed(m); if (places) { feed({ ...places, _page: undefined }); cur._places = true; } continue;
			}
			if (/^(?:body|h[1-6])$/.test(p?.tag ?? "") && linkedPop()) { page(m, words(m.blackAfter)); continue; }
			if (/^(?:body|h[1-6])$/.test(p?.tag ?? "") && (!cur || cur.tables.length > (cur._places ? 1 : 0))) { page(m, words(m.blackAfter)); continue; }
			if (cur) { feed(m); continue; }
			if (re("undone").test(t) || (p?.tag === "button" && /^\W*(?:go\s+to\s+(?:the\s+)?)?quiz\b/i.test(String(m.blackAfter ?? "").trim()))) return null;   // the school's own quiz and its questions
			page(m, words(m.blackAfter));
		}
		// a tick typed at one of the choices is the quiz's answer: the question over them goes with it
		if (c.quiz_answer) for (const [i, m] of out.entries()) {
			const b = m.nestedBundle, own = (x) => String((x.type === "tag" ? x.blackAfter : x.text) ?? "") + ((x.block?.marks ?? []).some((y) => y?.kind !== undefined) ? "\u2705" : "");
			if (b?.type !== "selectionBox" || b.tables.length || !b.memberItems.some((x) => /\u2705/u.test(own(x)))) continue;
			Object.assign(b, { type: "multiChoiceQuiz", canonTag: "mcq" });
			if (out[i - 1]?.type === "black") { b.memberItems.unshift(out[i - 1]); out[i - 1] = null; }
		}
		for (let i = out.length - 1; i >= 0; i--) if (!out[i]) out.splice(i, 1);
		if (!named && !src.some((m) => m.type === "nested") && (re("task").test(text) || src.some((m) => m.type === "tag" && re("makes").test(says(m))))) return null;   // a task told only in words
		if (!named && !src.some((m) => m.type === "nested") && (subs || (grids && !re("writing").test(text)))) return null;
		if (c.two) {
			// two tasks of different kinds, each with something of its own in it
			// the questions of the school's own quiz stay together, and a task that opens with another activity's number («7B Choose …») and has left its table outside is not this box's
			if (c.two.whole && src.some((m) => m.type === "tag" && new RegExp(c.two.whole, "i").test(says(m)))) return null;
			if (c.two.next_number && src.some((m, i) => { if (src.slice(i + 1).some((x) => x.type === "table" || x.type === "nested")) return false; const n = new RegExp(c.two.next_number, "u").exec(String((m.type === "tag" ? m.blackAfter : m.text) ?? "")); return n && n[1] !== String(bundle.activityId ?? "").replace(/\s/g, ""); })) return null;
			const boxes = out.filter((m) => m.type === "nested").map((m) => m.nestedBundle), full = (x) => linked(x) || x.tables?.length || words((x.memberItems ?? []).map((m) => (m.type === "black" ? m.text : m.blackAfter) ?? "").join(" ")) >= c.two.min_words;
			// «… ║ [accordion] …»: the table's last cell ran on past it, so the second task is the first one's own
			if (c.quiz_answer && boxes[0]?.tables.some((t) => (t.rows ?? []).some((r) => r.length > 1 && r.flatMap((x) => [...str(x).matchAll(RED)].map((y) => asks(y[1])).filter(Boolean)).some((y) => y.type === boxes[1]?.type && y.type !== boxes[0].type)))) return null;
			return (new Set(boxes.map((x) => x.type)).size > 1 || (same && boxes.length > 1 && boxes.every((x) => x.tables?.length))) && boxes.every(full) && boxes[0].type === bundle.type ? out : null;
		}
		return plain >= c.min_words && (subs || plain >= c.min_words_alone) ? out : null;
	}

	/** Every word a bundle has captured so far, its tables included. */
	static #capturedText(bundle) {
		const items = (bundle.memberItems ?? []).map((m) => `${m?.parse?.fragment ?? ""} ${m?.parse?.primary?.tag ?? ""} ${m?.text ?? ""} ${m?.blackAfter ?? ""}`);
		const tables = (bundle.tables ?? []).map((t) => JSON.stringify(t?.rows ?? t?.block?.rows ?? t ?? ""));
		return items.concat(tables).join("\n");
	}

	static #onlyNotesToSectionEnd(items, from, cfg) {
		for (let k = from; k < items.length; k++) {
			const x = items[k];
			if (x.type === "black") { if (!String(x.text ?? "").trim()) continue; return false; }
			if (x.type !== "tag") return false;
			const t = x.parse?.primary?.tag;
			if (t && (cfg.section_end_tags ?? []).includes(t)) return true;
			if (t && (cfg.skip_tags ?? []).includes(t) && !String(x.blackAfter ?? "").trim()) continue;
			if ((!t ||x.parse?.class === "instruction" || x.parse?.primary?.directive === "INSTRUCTION") && !String(x.blackAfter ?? "").trim()) continue;
			return false;
		}
		return true;
	}

	/**
	 * The callout box a table IS when it holds one non-empty cell whose first red run is a listed box tag, and no
	 * widget tag anywhere in the cell. Data member_rule.callout_table_terminates {tags}.
	 *
	 * @returns {string|null} the box tag, or null
	 */
	static #isVideoAlertTable(block, normaliser, cfg) {
		const rows = Array.isArray(block?.rows) ? block.rows : [];
		if (rows.length !== 1 || !Array.isArray(rows[0])) return false;
		const first = String(rows[0][0] ?? "").trim();
		if (!/^\u{1f534}\[RED TEXT\]/u.test(first)) return false;
		const tags = [...first.matchAll(/\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu)]
			.map((m) => normaliser.Parse(m[1]).primary?.tag ?? "");
		return tags[0] === cfg.first_tag && tags.slice(1).includes(cfg.with_tag);
	}

	/** THE BOX'S NAME STANDS ALONE. A one-cell table opening «[Alert] [Body]» in one red run, «[Alert Activity]» or «[Alert top / image]» read
	 *  as a body, an activity or a picture: its first run becomes the box's own tag, and any further tag of that run follows in its own. Data
	 *  member_rule.callout_table_terminates.opener_words {pattern, rename}; env CALLOUTOPEN_OFF. */
	static #boxTableOpener(items) {
		const c = DataService.Data.BoundaryBank?._meta?.member_rule?.callout_table_terminates?.opener_words;
		if (!c || c.enabled === false || !Array.isArray(items) || (typeof process !== "undefined" && process.env && process.env[c.env ?? "CALLOUTOPEN_OFF"])) return;
		const re = new RegExp(c.pattern, "iu");
		for (const it of items) {
			const rows = it?.block?.rows;
			if (!Array.isArray(rows)) continue;
			const full = rows.flatMap((r, y) => (Array.isArray(r) ? r : []).map((v, x) => [y, x, String(v ?? "")])).filter((z) => z[2].trim());
			if (full.length !== 1) continue;
			const [y, x, cell] = full[0], m = cell.match(/^\s*\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/u), k = m && m[1].match(re);
			if (!k) continue;
			// a box of notes and a picture to draw alone has nothing to hold
			if (!/\p{L}/u.test(cell.replace(/\u{1f534}\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/\[image:[^\]]*\]/gi, " "))) continue;
			const wrap = (v) => "\u{1f534}[RED TEXT] " + v + " [/RED TEXT]\u{1f534}";
			// the cell's own paragraphs (what the body path unfolds) take the same two
			const paras = it.block.cellParas?.[y]?.[x], pm = Array.isArray(paras) ? String(paras[0] ?? "").match(/^\s*\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/u) : null;
			if (pm && pm[1].trim() === m[1].trim()) {
				const left = ((k[2]?.trim() ? wrap(k[2].trim()) : "") + String(paras[0]).slice(pm[0].length)).trim();
				paras.splice(0, 1, wrap("[" + k[1].trim() + "]"), ...(left ? [left] : []));
			}
			rows[y][x] = wrap("[" + k[1].trim() + "]") + " / " + (k[2]?.trim() ? wrap(k[2].trim()) : "") + cell.slice(m[0].length).replace(/^\s*(?:\/ )?/, "");
		}
	}

	static #oneCellCalloutTable(block, normaliser, cfg) {
		const cells = (Array.isArray(block?.rows) ? block.rows : []).flatMap((row) => (Array.isArray(row) ? row : []))
			.map((c) => String(c ?? "").trim()).filter(Boolean);
		if (cells.length !== 1) return null;
		const runs = [...cells[0].matchAll(/\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu)].map((m) => m[1]);
		if (!runs.length || !/^\u{1f534}\[RED TEXT\]/u.test(cells[0])) return null;
		const first = normaliser.Parse(runs[0]).primary;
		if (!first || !(cfg.tags ?? []).includes(first.tag)) return null;
		if (runs.some((r) => normaliser.Parse(r).primary?.directive === "INTERACTIVE")) return null;
		// a bare layout word typed after the tag («[Alert] right») would print as the box's text on the page path
		const residue = runs[0].replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
		if (cfg.residue_keeps_capture && new RegExp(cfg.residue_keeps_capture, "i").test(residue)) return null;
		return first.tag;
	}

	/**
	 * Is this table a display widget AUTHORED AS A TABLE and nothing more — every cell either the
	 * display invocation's own cell (a listed type), a picture cell (image_cell_pattern, read after
	 * the red markers and emphasis are stripped) or empty? A table that also carries data cells (a
	 * quiz's options, a click drop's front / drop rows, [body] / heading cells around a bubble) is
	 * the open activity's OWN data table and is not. A red run that invokes no widget — a tag such as
	 * [image], the designer's note or layout request — is stripped before the cell is read, so the
	 * black text alone decides. Data
	 * member_rule.display_terminator_table_cells.{pure_table_only, image_cell_pattern, strip_red_notes}.
	 *
	 * @param {Object} block - a table block (block.rows = array of row arrays of cell text)
	 * @param {string|undefined} imagePattern - the picture-cell regex source
	 * @param {Object} normaliser - the tag normaliser (red-tag parse)
	 * @param {string[]} displayTypes - the listed display widget types
	 * @returns {boolean}
	 */
	static #displayTableIsPure(block, imagePattern, normaliser, displayTypes, stripRedNotes = true) {
		const rows = Array.isArray(block?.rows) ? block.rows : [];
		if (!rows.length) return false;
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		let imgRe = null;
		try { imgRe = new RegExp(imagePattern || "^(?:\\[\\s*image[^\\]]*\\]|\\[IMAGE:|_{0,2}https?://)", "i"); } catch { imgRe = /^(?:\[\s*image[^\]]*\]|\[IMAGE:|_{0,2}https?:\/\/)/i; }
		let displayCells = 0;
		for (const row of rows) {
			for (const cell of (Array.isArray(row) ? row : [])) {
				const raw = String(cell ?? "");
				let isDisplay = false;
				for (const m of raw.matchAll(RED)) {
					const parse = normaliser.Parse(m[1]);
					if (parse.primary?.directive === "INTERACTIVE"
						&& displayTypes.includes(this.#widgetTypeFor(parse.primary.tag, parse.primary.alias, normaliser))) { isDisplay = true; break; }
				}
				if (isDisplay) { displayCells++; continue; }
				// a red run that invokes ANOTHER widget makes the cell data (a quiz / hover typed in
				// its own cell); with strip_red_notes every other red run — a tag such as [image], the
				// designer's note or layout request («can the unicorn be above the list below») — is
				// stripped first and what is left in BLACK decides: nothing = an empty cell, a
				// picture address or placeholder = a picture cell, words = the activity's data
				let invokes = false;
				for (const m of raw.matchAll(RED)) {
					if (normaliser.Parse(m[1]).primary?.directive === "INTERACTIVE") { invokes = true; break; }
				}
				if (invokes) return false;
				const text = (stripRedNotes ? raw.replace(RED, "") : raw.replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, ""))
					.replace(/\*+/g, "").trim();
				// the cell's lines (the parsed text joins a cell's paragraphs with « / »): every
				// non-empty line a picture address or placeholder = a picture cell
				const lines = text.split(/\s+\/\s+|\s*\n\s*/).map((l) => l.replace(/^[\s\/|•·\-–]+/, "").trim()).filter(Boolean);
				if (!lines.length) continue;               // an empty cell (or red notes alone)
				if (lines.every((l) => imgRe.test(l))) continue;   // a picture cell
				return false;                              // a data cell — the activity's own table
			}
		}
		return displayCells > 0;
	};

	/** Collects hyperlinks + pasted URLs from an item into bundle.media. */
	static #harvestMedia(bundle, item) {
		const block = item.block;
		if (block?.links?.length) {
			for (const l of block.links) {
				if (!bundle.media.some((m) => m.target === l.target)) bundle.media.push(l);
			}
		}
		// bare pasted URLs in the visible text (common for iStock/video)
		const text = item.type === "black" ? item.text : (item.blackAfter ?? "");
		for (const u of text.matchAll(/https?:\/\/[^\s\]\)"<>]+/g)) {
			if (!bundle.media.some((m) => m.target === u[0])) {
				bundle.media.push({ text: "", target: u[0] });
			}
		}
	};
}

// Node export hook; browsers ignore it.
if (typeof module !== "undefined") module.exports = { InteractiveScanner };
