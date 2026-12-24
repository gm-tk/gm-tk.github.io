/**
 * ModuleResolver.js
 * ===========================================================================
 * WHAT THIS FILE DOES:
 * Three jobs — two pure data lookups plus THE shared run-preparation choke
 * point both conversion entries call:
 *  1. DETECT the module code from the uploaded material (filename and/or
 *     front-matter text) — never asked of the user.
 *  2. RESOLVE that code's structural ruleset through the Style Anchor
 *     Registry's four-tier cascade (defaults → subject → base → level),
 *     falling back to the Majority+Deviations registry for modules the
 *     corpus has never seen.
 *  3. PREPARE the ConversionRun — the "run" object, one mutable scratchpad
 *     created per conversion job that every later step reads from and
 *     writes onto (detected code, resolved rules, pages, notes, output
 *     files) — via PrepareRun: classify the extracted docs as the WT (the
 *     Writers Template — the source .docx full of the writer's [bracketed]
 *     tags) versus the media list (the companion .docx table of every
 *     image/video/audio used, with its source URL), detect + resolve, set
 *     run.mtkFlag, apply the unsupported-pathway refusal, parse the media
 *     items, and trim the WT front-matter — ONE sequence, so App.js (the
 *     browser entry point) and batch_convert.cjs (the Node command-line
 *     tool that converts many modules in bulk, for testing/regression —
 *     not something an end user runs) can never drift apart. Two separate
 *     copies of this prep logic would drift over time — one setting a flag
 *     the other forgot, one applying a refusal rule the other had relaxed —
 *     so the SAME module could produce DIFFERENT HTML depending on which
 *     entry point converted it. PrepareRun is the one shared sequence that
 *     both entries are required to call, so that kind of silent divergence
 *     cannot happen.
 *
 * WHY THE CASCADE (the project's core design):
 * Knowledge is layered and additive — a new module INHERITS from its
 * anchor. The resolver only WALKS the data; it never derives or rebuilds
 * rules. If a module needs different structure, that is a registry edit.
 *
 * DATA THIS FILE READS:
 * Style_Anchor_Registry.json (cascade + _meta.module_code_to_level),
 * Style_Anchor_Registry_Majority_And_Deviations.json (unknown modules);
 * PrepareRun additionally reads Emit_Templates.elements.dual_language
 * (the flag controlling whether the bilingual/Te Reo rendering pathway is
 * enabled — see PrepareRun's unsupported-pathway check below) +
 * Input_Doc_Rules (unsupported_pathways, wt_page_tracking).
 *
 * NEVER IN THIS FILE: `if (moduleCode === "…")` — that is the v1 death
 * spiral. Module-specific knowledge lives in the registry only.
 * ===========================================================================
 */

class ModuleResolver {

	/**
	 * Detects the module code from the available evidence.
	 *
	 * HOW IT WORKS (strongest evidence first):
	 *  1. Filenames: "OSAH401 Writers Template.docx" → the first code-shaped token.
	 *  1b. A filename's leading token the library index knows, whatever its shape.
	 *  1c. The template's own "Module code:" front-matter line.
	 *  2. Front-matter text: the first code-shaped token in the first blocks.
	 * Conflicting candidates → keep the first one, surface a warning
	 * (never silently pick).
	 *
	 * THE CODE SHAPE (Input_Doc_Rules.module_code_detection.code_shape, env
	 * CODESHAPE_OFF): every form a module code takes — 2 to 8 letters before
	 * 2–4 digits (ENGC101, ANZHFUN01, LGSOFUN01), a digit inside the letters
	 * (TRM1FUN18), the inquiry families' hyphen codes (PRIINQ-05, SSSINQ-01)
	 * and the WHA family, with or without digits (CHWHA, PWYWHA1) — bounded so
	 * a code is never part of a longer run of letters or digits (a space,
	 * underscore, hyphen or dot is a boundary, so "SMFUN02_WT.docx" reads as
	 * SMFUN02). A token whose letters are one of the listed not-code words
	 * (PHASE2, YEAR10, COVID19) is passed over. Switched off, the classic shape
	 * stands — 2–6 letters + 2–4 digits (+RR) between word boundaries — and
	 * step 1c is skipped.
	 *
	 * A CODE WITH NO DIGITS (a letters-only family no form describes) cannot be
	 * told from an ordinary capitalised word on its own, so it is read only when
	 * two independent sources agree: the template's own Module code line names
	 * it, written in capitals, AND the sprint sheets' code list holds it
	 * (data/Sprint_Module_Codes.json; code_shape.sprint_confirmed, env
	 * SPRINTCODE_OFF). Neither source alone is enough — the sprint sheets also
	 * name subject abbreviations (MTK, NCEA), and Module code lines carry made-up
	 * labels (FUNTUHI) and placeholders.
	 *
	 * @param {Object} options
	 * @param {string[]} options.filenames - uploaded file names
	 * @param {Object[]} options.allBlocks - extracted blocks (pre-trim, so
	 *                   front-matter fields are still visible)
	 * @param {ConversionRun} options.run - for surfacing notes
	 * @returns {string|null} the module code (uppercased) or null
	 */
	static DetectModuleCode({ filenames = [], allBlocks = [], run }) {
		const shape = this.CodeShape();
		// the classic shape: 2–6 letters + 2–4 digits, optionally a trailing
		// letter pair (e.g. ANZH102RR)
		const codeRx = /\b([A-Z]{2,6}\d{2,4}(?:RR)?)\b/;
		const find = shape
			? (text) => this.FindCode(text, shape)
			: (text) => String(text).toUpperCase().match(codeRx)?.[1] ?? null;

		const candidates = [];

		// 1) filenames — the strongest signal in practice
		for (const name of filenames) {
			const code = find(name);
			if (code) candidates.push({ code, from: `filename "${name}"` });
		}

		// 1b) a filename's LEADING token that the structure index KNOWS is the module
		// code, whatever its shape: a code no listed form describes still resolves when the
		// library knows it (with the classic shape: CHWHA / GEWHA have no digits, ANZHFUN05 has
		// seven letters, PWYWHA1 one digit — and its front matter mentions PWY1000, which must
		// not become its code). Only when no filename carried a code-shaped token, so every
		// module the shape already names keeps its path. Data Input_Doc_Rules
		// .module_code_detection.registry_token; env CODEREG_OFF.
		const regCfg = DataService.Data.InputDocRules?.module_code_detection?.registry_token;
		const regOn = regCfg && regCfg.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[regCfg.env || "CODEREG_OFF"]);
		if (regOn && !candidates.length) {
			const known = DataService.Data.ModuleStructureIndex?.module_meta ?? {};
			const sepRx = new RegExp(regCfg.separators || "[\\s_.\\-]+");
			for (const name of filenames) {
				const tok = String(name).split(sepRx).filter(Boolean)[0]?.toUpperCase() ?? "";
				if (tok.length >= (regCfg.min_length ?? 3) && Object.prototype.hasOwnProperty.call(known, tok)) {
					candidates.push({ code: tok, from: `filename "${name}" (a registry-known code)` });
				}
			}
		}

		// 1c) the template's own "Module code" line (a front_matter_metadata moduleCode label,
		// with or without a colon — "Module Code GEO1006"), read with the code shape. The first
		// labelled line holding a code counts (a later one is often the template's stale
		// example), and a space typed between the letters and the digits ("TWHA 901") is closed
		// up. Ahead of any other code the front matter mentions first (a PWYWHA1 template also
		// names PWY1000). Only when no filename carried the code. Data code_shape.label_line.
		// A line holding no code-shaped token may still name a code with no digits: the first
		// capitalised word on it that the sprint sheets' code list holds (SprintCode).
		if (shape && shape.labelLine && !candidates.length) {
			const labels = (DataService.Data.InputDocRules?.front_matter_metadata?.fields?.moduleCode?.labels ?? [])
				.map((l) => new RegExp("^\\s*" + l.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+")
					+ "(?:\\s*[:\\-\u2013\u2014]\\s*|\\s+)(\\S.*)$", "is"));
			for (const b of allBlocks.slice(0, 40)) {
				if (b.kind !== "para") continue;
				const text = b.text.replace(/\u{1f534}/gu, "").replace(/\[\/?RED TEXT\]/g, "").replace(/\*\*/g, "");
				const value = labels.map((rx) => text.match(rx)?.[1]).find(Boolean);
				if (!value) continue;
				let code = find(value.replace(/([A-Za-z])\s+(?=\d)/g, "$1"));
				let from = "the template's Module code line";
				if (!code) {
					code = this.SprintCode(value, shape);
					from = "the template's Module code line, confirmed by the sprint sheets";
				}
				if (code) { candidates.push({ code, from }); break; }
			}
		}

		// 2) front-matter "Module code:" line or early code mention
		for (const b of allBlocks.slice(0, 40)) {
			if (b.kind !== "para") continue;
			const code = find(b.text);
			if (code) { candidates.push({ code, from: "document front-matter" }); break; }
		}

		if (!candidates.length) {
			run?.AddNote("error", "ModuleResolver",
				"No module code found in filenames or front-matter — converting with global defaults; outputs named MODULE.");
			return null;
		}

		// conflict check — surfacing rule: report disagreement, use the first
		const unique = [...new Set(candidates.map((c) => c.code))];
		if (unique.length > 1) {
			run?.AddNote("warn", "ModuleResolver",
				`Multiple module-code candidates found (${unique.join(", ")}) — using ${candidates[0].code} from ${candidates[0].from}.`);
		}
		if (run) run.codeSource = candidates[0].from;
		return candidates[0].code;
	};

	static #shape = null;      // the compiled code shape (CodeShape)
	static #shapeCfg = null;   // the data block it was compiled from

	/**
	 * The module-code shape from Input_Doc_Rules.module_code_detection.code_shape,
	 * compiled once: the listed forms as one pattern, bounded on both sides by
	 * anything that is not a letter or a digit, plus the not-code words. Null when
	 * the data flag is off or its env (CODESHAPE_OFF) is set — the callers then use
	 * the classic shape.
	 *
	 * @returns {?{rx: RegExp, stop: Set<string>, labelLine: boolean}}
	 */
	static CodeShape() {
		const cfg = DataService.Data.InputDocRules?.module_code_detection?.code_shape;
		if (!cfg || cfg.enabled === false) return null;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "CODESHAPE_OFF"]) return null;
		if (this.#shapeCfg !== cfg) {
			const forms = (cfg.forms ?? []).map((f) => `(?:${f})`).join("|");
			this.#shape = {
				rx: new RegExp(`(?<![A-Z0-9])(${forms})(?![A-Z0-9])`, "g"),
				stop: new Set((cfg.not_code_stems ?? []).map((s) => String(s).toUpperCase())),
				labelLine: cfg.label_line !== false,
				sprint: cfg.sprint_confirmed ?? null,
				sprintCodes: null,
			};
			this.#shapeCfg = cfg;
		}
		return this.#shape;
	};

	/**
	 * A module code with NO digits, confirmed by the sprint sheets: the first
	 * word on a Module code line written in capitals (sprint_confirmed's letter
	 * range) that data/Sprint_Module_Codes.json lists. Null when nothing on the
	 * line qualifies, or when sprint_confirmed is off (data flag, or its env
	 * SPRINTCODE_OFF), or the list is not loaded.
	 *
	 * @param {string} value - the text after the Module code label
	 * @param {{sprint: ?Object, sprintCodes: ?Set<string>}} shape - from CodeShape()
	 * @returns {string|null} the code, or null
	 */
	static SprintCode(value, shape) {
		const cfg = shape?.sprint;
		if (!cfg || cfg.enabled === false) return null;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "SPRINTCODE_OFF"]) return null;
		if (!shape.sprintCodes) {
			const list = DataService.Data.SprintModuleCodes?.codes;
			if (!Array.isArray(list)) return null;
			shape.sprintCodes = new Set(list.map((c) => String(c).toUpperCase()));
		}
		const word = new RegExp(`(?<![A-Za-z0-9])([A-Z]{${cfg.min_letters ?? 3},${cfg.max_letters ?? 8}})(?![A-Za-z0-9])`, "g");
		for (const m of String(value ?? "").matchAll(word)) {
			if (shape.sprintCodes.has(m[1])) return m[1];
		}
		return null;
	};

	/**
	 * The first module code in a piece of text, read with CodeShape()'s pattern
	 * (the text is upper-cased first). A token whose leading letters are one of
	 * the not-code words is passed over and the search goes on.
	 *
	 * @param {string} text - a filename or a paragraph
	 * @param {{rx: RegExp, stop: Set<string>}} shape - from CodeShape()
	 * @returns {string|null} the code, or null when the text holds none
	 */
	static FindCode(text, shape) {
		for (const m of String(text ?? "").toUpperCase().matchAll(shape.rx)) {
			if (!shape.stop.has(m[1].match(/^[A-Z]+/)?.[0] ?? "")) return m[1];
		}
		return null;
	};

	/**
	 * Resolves the full ruleset for a module code through the cascade.
	 *
	 * HOW THE WALK WORKS (registry _meta.resolver):
	 * Start from defaults, then overlay subject_rules, base_rules, and the
	 * level delta — lowest tier wins because it is applied last. PATTERN
	 * fields ({overview, lesson[, final]} objects) resolve as WHOLE objects,
	 * never per-key merged (a half-merged pattern would invent a structure
	 * no real module has).
	 *
	 * UNKNOWN MODULES:
	 * - Known base, new module → the level's rules at that base (sibling
	 *   inheritance; nearest level when the exact one is absent).
	 * - Entirely new series → Majority_And_Deviations master_instructions
	 *   for the subject+phase… which requires knowing the subject. When we
	 *   can't even find the base prefix, we fall back to global defaults
	 *   and SAY SO loudly.
	 *
	 * @param {string|null} code - detected module code
	 * @param {ConversionRun} run - for surfacing the resolution path
	 * @returns {Object} resolved ruleset (all 11 tracked fields present)
	 */
	static Resolve(code, run) {
		const REG = DataService.Data.StyleRegistry;
		// defensive clone — resolved rules get annotated downstream and must
		// never mutate the loaded registry (standards §5)
		const rules = structuredClone(REG.defaults);
		const path = ["defaults"];

		// THE UNIVERSAL-FIELD FALLBACK (as for SCCH302, the first module of a
		// brand-new subject). Some registry tiers hold the literal string "n/a"
		// — a mining-failed marker, never a real output value — and a plain
		// Object.assign walk would let it BURY the correct defaults ("body
		// class='n/a'", a script URL of https://n/a.desire2learn.com/… → the
		// page loads with no styling at all). Two data-driven rules from
		// _meta.universal_fields handle the whole class (see its _doc):
		//   1. UNKNOWN-LITERAL SKIP — #overlayRules below refuses to overlay
		//      any field holding an unknown literal, so the nearest REAL tier
		//      (ultimately defaults) keeps the field; a final sweep guards
		//      every other source (the Majority registry carries them too).
		//   2. EVIDENCE FLOOR — a matched base with NO gold-built member in
		//      Module_Structure_Index is untrustworthy WHOLESALE: the listed
		//      fields resolve from defaults and run.registryDefaultsApplied
		//      is set (the first-in-series signal MenuBuilder's default
		//      lesson-menu label row keys on).
		// Env toggle: SKELDEFAULT_OFF (switches both rules off — the plain walk).
		const uf = REG._meta?.universal_fields;
		const ufOn = uf && uf.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.SKELDEFAULT_OFF);

		if (!code) {
			run?.AddNote("warn", "ModuleResolver", "No module code — resolved from global defaults only.");
			if (run) {
				run.resolutionPath = path.join(" → ");
				if (ufOn) run.registryDefaultsApplied = true;
			}
			return rules;
		}

		const found = this.#findInRegistry(code, REG);
		let skippedUnknown = 0;

		if (found) {
			const { subjectName, subject, baseName, base, levelName, level, exactMember } = found;
			skippedUnknown += this.#overlayRules(rules, subject.subject_rules, ufOn ? uf : null);
			path.push(`subject "${subjectName}"`);
			// group identity for the HTML-convention cascade (resolved after
			// the field merge below, once template_phase is known)
			if (run) { run.subjectName = subjectName; run.seriesCode = baseName; }
			skippedUnknown += this.#overlayRules(rules, base.base_rules, ufOn ? uf : null);
			path.push(`base ${baseName}`);
			if (level) {
				skippedUnknown += this.#overlayRules(rules, level.delta, ufOn ? uf : null, "level");
				path.push(`level ${levelName}`);
			}
			if (!exactMember) {
				run?.AddNote("info", "ModuleResolver",
					`${code} is not in the registry members — inherited from its ${level ? `level ${levelName}` : `base ${baseName}`} (sibling rule).`);
			}

			// page_model exceptions: a member listed as deviating from the
			// level's majority flips between single-file and multi-file
			const exceptions = level?.delta?.page_model_exceptions ?? [];
			// an exception whose multi-file evidence was the human build's empty template shells is void (SSFUN07's three
			// ~1 KB SSFUN07-RR_* files): the level's own page model stands. Data <level>.delta.page_model_exceptions_void; env PMEXVOID_OFF.
			const _pmVoid = (level?.delta?.page_model_exceptions_void ?? []).includes(code)
				&& !(typeof process !== "undefined" && process.env && process.env.PMEXVOID_OFF);
			if (exceptions.includes(code) && _pmVoid) {
				run?.AddNote("info", "ModuleResolver",
					`${code}'s recorded page_model exception is void (its multi-file evidence was empty template shells) — using ${rules.page_model}.`);
			} else if (exceptions.includes(code)) {
				rules.page_model = rules.page_model === "single-file" ? "multi-file" : "single-file";
				run?.AddNote("info", "ModuleResolver",
					`${code} is a recorded page_model exception — using ${rules.page_model}.`);
			}

			// TEMPLATE DELTAS (the #module-code chip's presence is the example). A registry level can
			// hold modules of TWO template families — the BLL1 level is seven INQUIRY parents
			// (BLL110 … BLL170, almost never a chip) plus 56 STANDARD children (a chip
			// on every page) — and one level delta cannot say both. `template_deltas` is a fifth,
			// optional tier at a base or a level: {"<template_type>": {field: value}}, overlaid
			// AFTER the level delta when the module's template type is known from
			// Module_Structure_Index.module_meta (the same index the evidence floor reads). A
			// module the index does not know gets no template delta — the level's value stands.
			// Pattern fields resolve as whole objects; unknown
			// literals are skipped (#overlayRules). Data flag: StyleRegistry._meta.template_deltas
			// .enabled. Env toggle: TMPLDELTA_OFF (the level's value stands for every module).
			const td = REG._meta?.template_deltas;
			const tdOn = td && td.enabled !== false
				&& !(typeof process !== "undefined" && process.env && process.env.TMPLDELTA_OFF);
			if (tdOn) {
				const tt = DataService.Data.ModuleStructureIndex?.module_meta?.[code]?.template_type;
				if (tt) {
					let applied = 0;
					for (const tier of [base.template_deltas?.[tt], level?.template_deltas?.[tt]]) {
						if (!tier) continue;
						skippedUnknown += this.#overlayRules(rules, tier, ufOn ? uf : null);
						applied++;
					}
					if (applied) path.push(`template ${tt}`);
				}
			}
			// CODE-PREFIX DELTAS (the lesson chip's FORM is the example). A registry level is keyed by
			// the hundreds digit, but a family's convention can turn on the TENS digit: the BLL14x /
			// 15x / 16x human builds carry a DECIMAL lesson chip ("1.0") under a level whose delta says
			// padded ("01"), and the BLL26x / 27x human builds carry the padded chip under a level whose
			// base says decimal — each sub-series near-uniform. `prefix_deltas` is a
			// SIXTH, optional tier at a base or a level: {"<code prefix>": {field: value}}, the
			// LONGEST matching prefix wins, overlaid after the level AND template deltas. Unlike the
			// other tiers an object-valued field is merged PER KEY, so a row may say only
			// {module_code: {lesson: "decimal"}} and leave the overview form alone (the Inquiry
			// parent BLL140's template-delta `overview: absent` still stands under the BLL14 row).
			// Data flag: StyleRegistry._meta.code_prefix_deltas.enabled. Env toggle:
			// PREFIXDELTA_OFF (the level's value stands for every module).
			const pd = REG._meta?.code_prefix_deltas;
			const pdOn = pd && pd.enabled !== false
				&& !(typeof process !== "undefined" && process.env && process.env[pd.env || "PREFIXDELTA_OFF"]);
			if (pdOn) {
				const upperCode = code.toUpperCase();
				const pick = (map) => {
					if (!map || typeof map !== "object") return null;
					let bestKey = null;
					for (const k of Object.keys(map)) {
						if (k.startsWith("_")) continue;
						if (upperCode.startsWith(k.toUpperCase()) && (!bestKey || k.length > bestKey.length)) bestKey = k;
					}
					return bestKey ? [bestKey, map[bestKey]] : null;
				};
				const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
				for (const hit of [pick(base.prefix_deltas), pick(level?.prefix_deltas)]) {
					if (!hit) continue;
					const [key, tier] = hit;
					const src = structuredClone(tier ?? {});
					for (const [f, v] of Object.entries(src)) {
						if (f.startsWith("_")) continue;
						if (isObj(v) && isObj(rules[f])) rules[f] = { ...rules[f], ...v };
						else rules[f] = v;
					}
					path.push(`prefix ${key}`);
				}
			}
			// EVIDENCE FLOOR (rule 2 above). A base whose registry members
			// include NO gold-built module on disk (Module_Structure_Index —
			// the SCCH base lists only the phantom "SCCH301") mined its
			// pattern values ("—" chips, "none" menus, free-text literals)
			// from nothing: resolve every universal field from the defaults
			// tier instead, and flag the run as a first-in-series module.
			if (ufOn) {
				const msi = DataService.Data.ModuleStructureIndex ?? {};
				const goldIndex = new Set([
					...Object.keys(msi.modules ?? {}),
					...Object.keys(msi.module_meta ?? {}),
				]);
				let evidence = goldIndex.has(code) ? 1 : 0;
				for (const lvl of Object.values(base.levels ?? {})) {
					for (const m of lvl.members ?? []) {
						const mc = String(m).replace(/\.html$/i, "");
						if (mc !== code && goldIndex.has(mc)) evidence++;
					}
				}
				if (evidence < (uf.min_evidence ?? 1)) {
					let restored = 0;
					for (const f of uf.fields ?? []) {
						if (REG.defaults[f] === undefined) continue;
						if (JSON.stringify(rules[f]) !== JSON.stringify(REG.defaults[f])) restored++;
						rules[f] = structuredClone(REG.defaults[f]);
					}
					if (run) run.registryDefaultsApplied = true;
					path.push("evidence floor → defaults");
					run?.AddNote("warn", "ModuleResolver",
						`${code}: its registry group (base ${baseName}) has no gold-built member in the library index — a first-in-series module. ${restored} mined field(s) were untrustworthy and resolved from the library-wide defaults instead (universal-field evidence floor; env SKELDEFAULT_OFF reverts).`);
				}
			}
		} else {
			// entirely unknown series → majority master instructions
			const majority = this.#resolveFromMajority(code, run);
			if (majority) {
				skippedUnknown += this.#overlayRules(rules, majority.rules, ufOn ? uf : null);
				path.push(majority.path);
			} else {
				run?.AddNote("warn", "ModuleResolver",
					`${code}: no registry entry and no majority ruleset found — using global defaults. Check the code, or add the series to the registry.`);
				if (run && ufOn) run.registryDefaultsApplied = true;
			}
		}

		// FINAL SWEEP (rule 1's belt): no unknown literal may survive into
		// the resolved rules from ANY source — restore the defaults value.
		if (ufOn && skippedUnknown > 0) {
			run?.AddNote("info", "ModuleResolver",
				`${skippedUnknown} mined registry field(s) held the unknown literal "n/a" — kept the nearest real tier / library-wide default instead (universal-field fallback; env SKELDEFAULT_OFF reverts).`);
		}
		if (ufOn) {
			const isU = this.#unknownTester(uf);
			for (const f of uf.fields ?? []) {
				const v = rules[f];
				const bad = isU(v) || (v && typeof v === "object" && !Array.isArray(v)
					&& Object.values(v).some(isU));
				if (bad && REG.defaults[f] !== undefined) rules[f] = structuredClone(REG.defaults[f]);
			}
		}

		if (run) {
			run.resolutionPath = path.join(" → ");
			// the convention-registry group key: subject × template_phase —
			// the SAME grouping as the level-scope/phase-consistency audits
			run.groupKey = run.subjectName && rules.template_phase
				? `${run.subjectName}|${rules.template_phase}` : null;
		}
		return rules;
	};

	/**
	 * THE SHARED RUN-PREPARATION CHOKE POINT.
	 *
	 * A "choke point" here means a single function that both conversion
	 * entry points are REQUIRED to funnel their setup work through, instead
	 * of each writing its own version of that setup. That is what makes it
	 * impossible for the two entries to quietly reinvent — and diverge
	 * from — the same sequence of steps.
	 *
	 * Both conversion entries (App.js #convert and batch_convert.cjs
	 * convertModule) MUST call this instead of running their own prep
	 * sequence. The exact ORDER of the statements below matters and should
	 * not be reordered casually: a large number of already-converted
	 * modules depend on this precise sequence to reproduce their exact
	 * output, so shuffling the steps — even ones that look independent —
	 * risks silently changing the output for modules that already convert
	 * correctly today.
	 *
	 * One known imprecision, kept as-is deliberately: run.mtkFlag (set
	 * below) currently causes bilingual/Te Reo rendering to trigger a
	 * little more broadly than strictly necessary. Narrowing exactly when
	 * it fires is known, separate follow-up work — not something to "fix"
	 * opportunistically inside this function.
	 *
	 * Entries keep for themselves ONLY what genuinely differs: acquiring +
	 * extracting the .docx bytes (browser File objects vs fs), UI/progress
	 * reporting, and what to DO on a refusal (App renders the summary;
	 * batch throws). `_verify_entry_parity.cjs` guards this contract.
	 *
	 * @param {Object} options
	 * @param {Object[]} options.docs - [{name, doc}] extracted uploads, in
	 *                   the entry's natural order (upload order / readdir)
	 * @param {ConversionRun} options.run - the run to prepare (mutated)
	 * @param {TagNormaliser} options.normaliser - the compiled matcher
	 * @returns {Object} { ok:true, wt, mediaSource } on success;
	 *                   { ok:false, reason:"no-wt" } when no WT was found;
	 *                   { ok:false, reason:"unsupported", unsupported, wt,
	 *                     mediaSource } on a data-driven refusal.
	 */
	static PrepareRun({ docs = [], run, normaliser, istockAcksText = null, istockAcksFiles = null,
		referenceCode = null, referenceHtmlFiles = null, referenceSpec = null }) {
		// ---- classify the inputs (WT = content opener; media list = table) --
		let wt = null;
		let mediaSource = null;
		const medias = [];
		for (const d of docs) {
			// A page-boundary marker typed as a table ROW (PMT101's
			// one-table MTK template) becomes the paragraph the recogniser and
			// the page splitter expect; the SAME array comes back for every
			// other document, so the load-bearing
			// order below is untouched. Env ROWMARKER_OFF switches it off.
			d.doc.blocks = DocxExtractor.PromoteTableRowMarkers(d.doc.blocks, normaliser, run);
			const isWt = DocxExtractor.LooksLikeWritersTemplate(d.doc.blocks, normaliser);
			// a document that is not the Writers Template keeps none of its pasted-picture lines (Input_Doc_Rules.pasted_pictures)
			if (!isWt) DocxExtractor.StripPastedTokens(d.doc.blocks);
			const mediaTable = MediaListParser.FindMediaTable(d.doc.blocks);
			if (isWt && !wt) wt = d;
			if (mediaTable) medias.push({ ...d, mediaTable, isWt });
		}
		// Several documents hold a media table (ENGS404: «Media List», «Media List (additions)» and a 2nd-proof one): the one read was the
		// first the computer listed, which differs between Windows, Linux and the browser. The plain Media List is read, then an
		// additions list, then the Writers Template's own, by name. Data Input_Doc_Rules.media_list_choice; env MEDIAORDER_OFF.
		const mc = DataService.Data.InputDocRules.media_list_choice;
		if (mc && mc.enabled !== false && medias.length > 1 && !(typeof process !== "undefined" && process.env && process.env[mc.env ?? "MEDIAORDER_OFF"])) {
			const later = new RegExp(mc.later_pattern, "i");
			const rank = (d) => (d.isWt ? 2 : later.test(d.name) ? 1 : 0);
			medias.sort((a, b) => rank(a) - rank(b) || (String(a.name) < String(b.name) ? -1 : 1));
			// an additions list holds only what the main list lacks: its rows follow the main list's
			if (mc.add_later !== false) medias[0].more = medias.slice(1).filter((d) => rank(d) === 1).map((d) => d.mediaTable);
			run.AddNote("info", "ModuleResolver", `${medias.length} documents hold a media table; read first: ${medias[0].name}.`);
		}
		mediaSource = medias[0] ?? null;
		// The ACTIVITY-TABLE dialect (the XOTP reader family: no red
		// tags, the structure in a "Section heading | Text/Activity" table). When
		// the standard chain found no Writers Template, such a document IS the
		// WT; it is refused by name below until its adapter is enabled. Only the
		// XOTP documents take this shape, so every other run is untouched.
		// Data: Input_Doc_Rules.input_shapes.activity_table · Env: ACTTABLE_OFF.
		let activityTable = false;
		if (!wt) {
			const at = docs.find((d) => DocxExtractor.IsActivityTableDoc(d.doc.blocks));
			if (at) { wt = at; activityTable = true; }
		}
		if (!wt) return { ok: false, reason: "no-wt", wt: null, mediaSource };

		// ---- module identity + rules (this exact order is load-bearing — see the ORDER note in this method's JSDoc above) ----
		// filenames: WT-name FIRST (preserves the batch candidate priority),
		// then the other uploads (preserves the App coverage superset).
		run.moduleCode = this.DetectModuleCode({
			filenames: [wt.name, ...docs.filter((d) => d !== wt).map((d) => d.name)],
			allBlocks: wt.doc.blocks,
			run,
		});
		run.metadata = wt.doc.metadata ?? {};   // front-matter info fields
		run.mtkFlag = !!wt.doc.mtkFlag;   // the docx's own bilingual/Te-Reo signature flag, set independently of whatever the Style Anchor Registry resolved for this module -> feeds reoMode below
		// the activity-table WT is refused BY NAME (the data-driven
		// "unsupported" route the App and the batch converter already render)
		// until input_shapes.activity_table.adapter is enabled; the module code
		// above is kept so the summary names the module.
		if (activityTable) {
			const atCfg = DataService.Data.InputDocRules.input_shapes.activity_table;
			const adapterOn = atCfg.adapter && atCfg.adapter.enabled === true
				&& !(typeof process !== "undefined" && process.env && process.env[atCfg.adapter.env || "ACTTABLEADAPT_OFF"]);
			if (!adapterOn) {
				run.AddNote("info", "ModuleResolver",
					`${run.moduleCode ?? "This document"}: activity-table Writers Template recognised — the adapter is not enabled, nothing converted.`);
				return { ok: false, reason: "unsupported", unsupported: { label: atCfg.label, action: atCfg.action }, wt, mediaSource };
			}
			// The adapter: the table becomes the synthetic red-tag
			// stream (TITLE BAR / LESSON N / Lesson Overview / H2 / H3 / Body /
			// alert / Activity / widget invocations / button / End page) and the
			// standard pipeline runs unchanged behind it. Env ACTTABLEADAPT_OFF.
			const adapted = DocxExtractor.AdaptActivityTable(wt.doc.blocks, normaliser, run);
			if (adapted === wt.doc.blocks) {
				return { ok: false, reason: "unsupported", unsupported: { label: atCfg.label, action: atCfg.action }, wt, mediaSource };
			}
			wt.doc.blocks = adapted;
			wt.doc.hasContentStart = true;
			run.noOverviewPage = atCfg.adapter.no_overview_page === true;   // the splitter's RR-4 folds the title bar into lesson 1
			run.pageTitleFromModule = atCfg.adapter.page_title === "module";   // the splitter skips the heading harvest
			run.activityBoxBare = atCfg.adapter.activity_box === "bare";   // ActivitiesBuilder: the box holds its content directly
			run.lessonTitleRepeatsModule = atCfg.adapter.lesson_title_repeats_module === true;   // SkeletonBuilder: the second lesson h1
		}
		run.resolvedRules = this.Resolve(run.moduleCode, run);
		// the module's own year band, read before a chosen reference module re-resolves the rules
		const ownYearBand = this.#ownYearBand(run);

		// ---- REFERENCE-MODULE override ----------------------------------------
		// The upload UI's "Reference module" panel lets the person either PICK
		// a different library module to inherit from (referenceCode) or, when
		// no suitable module exists, UPLOAD the finished HTML of a module to
		// emulate (referenceHtmlFiles → ReferenceMiner.Distil). Both are
		// EXPLICIT user choices carried into this ONE shared prep sequence —
		// a batch run passes neither, so the default path is unchanged. The
		// suggested reference shown in the UI is advisory-only and never
		// reaches this code.
		// Data flag: Emit_Templates.reference_module · Env toggle: REFMOD_OFF.
		const rmCfg = DataService.Data.EmitTemplates?.reference_module;
		const rmOn = rmCfg && rmCfg.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.REFMOD_OFF);
		// ---- "MAKE YOUR OWN TEMPLATE" ---------------------------------------
		// The person chose a subject + phase + template instead of a specific
		// module: ReferenceMiner.PickBySpec finds the MOST TYPICAL library
		// module of the narrowest matching pool (the TEMPLATE is never
		// relaxed — it dictates the content/lesson layout; phase, then
		// subject, are relaxed when no module matches all three) and the
		// structure inherits from it through the SAME referenceCode pathway.
		if (rmOn && (rmCfg.custom_template?.enabled !== false)
			&& referenceSpec?.subject && referenceSpec?.phase && referenceSpec?.template) {
			const pick = ReferenceMiner.PickBySpec(referenceSpec);
			if (pick) {
				run.referenceSpec = { ...referenceSpec };
				run.referenceCode = pick.code;
				run.resolvedRules = this.Resolve(pick.code, run);
				run.AddNote("info", "ModuleResolver",
					`Make your own template: ${referenceSpec.subject} · ${referenceSpec.phase} · `
					+ `${referenceSpec.template} → structure inherited from ${pick.code}, the most `
					+ `typical of the ${pick.n} library module(s) matching ${pick.matched}`
					+ `${pick.matched === "subject + phase + template" ? "" :
						" (no module matches all three choices — the closest pool KEEPING THE TEMPLATE was used)"}. `
					+ `Env REFMOD_OFF reverts.`);
			} else {
				run.AddNote("warn", "ModuleResolver",
					`Make your own template: no library module carries the "${referenceSpec.template}" `
					+ `template at all — converting from ${run.moduleCode ?? "the module"}'s own registry home instead.`);
			}
		} else if (rmOn && referenceCode && referenceCode !== run.moduleCode) {
			run.referenceCode = referenceCode;
			// re-resolve the structural rules AS the chosen reference module —
			// the module keeps its own code/titles/naming; only the inherited
			// page structure follows the reference. Resolve() re-annotates the
			// run (subjectName / seriesCode / groupKey / resolutionPath) with
			// the reference's registry home, which is exactly the point.
			run.resolvedRules = this.Resolve(referenceCode, run);
			run.AddNote("info", "ModuleResolver",
				`Reference module override: page structure resolved from ${referenceCode} `
				+ `(chosen at upload) instead of ${run.moduleCode ?? "the module"}'s own registry home. `
				+ `Env REFMOD_OFF reverts.`);
			this.#keepOwnYearBand(run, ownYearBand);
		}
		if (rmOn && referenceHtmlFiles?.length) {
			const distilled = ReferenceMiner.Distil(referenceHtmlFiles, run);
			if (distilled) {
				run.referenceDistilled = distilled;
				const applied = ReferenceMiner.Overlay(run, distilled);
				run.AddNote("info", "ModuleResolver",
					`Reference HTML applied: ${applied} structural field(s) mined from the uploaded `
					+ `reference pages${distilled.referenceCode ? ` of ${distilled.referenceCode}` : ""} `
					+ `now steer this conversion; the distilled template file ships with the outputs `
					+ `(send it to Gavin to add this reference to PageForge's templated modules).`);
			}
		}

		// MTK/TRR unsupported pathway: a module carrying the MTK/TRR bilingual
		// signature is refused only when it ISN'T actually recognised as
		// bilingual (reoTranslate) — a real bilingual module converts normally,
		// while anything else is refused safely rather than risk wrong output.
		// Env REOTRANSLATE_OFF (or data flag dual_language.enabled:false) refuses
		// EVERY module carrying the signature.
		const dlOn = (DataService.Data.EmitTemplates?.elements?.dual_language?.enabled !== false)
			&& !(typeof process !== "undefined" && process.env && process.env.REOTRANSLATE_OFF);
		const reoModule = /reoTranslate/i.test(run.resolvedRules?.body_class || "");
		const unsupported = (dlOn && reoModule) ? null
			: DataService.Data.InputDocRules.unsupported_pathways.find((u) =>
				wt.doc.mtkFlag && (u.also_requires_code_prefix ?? [])
					.some((p) => (run.moduleCode ?? "").startsWith(p)));
		if (unsupported) return { ok: false, reason: "unsupported", unsupported, wt, mediaSource };

		// ---- verified iStock acknowledgements file (optional) ---------------
		// A *_istock-acks.txt supplied with the uploads (or
		// sitting in the module folder for a batch run) carries API-sourced,
		// definitely-correct iStock acknowledgement lines; parsed HERE (the one
		// shared prep sequence) so the browser and batch entries behave identically.
		// Data flag: Acks_Formats.istock_acks_file · Env toggle: ISTOCKACKS_OFF
		//
		// WHICH uploaded .txt is the acks file is decided
		// HERE too, from the file CONTENTS rather than its name (per-module names
		// like _istock-acks-OSAI501.txt are allowed, which a
		// filename-ends-with rule cannot cover). Both entries hand in
		// every .txt they were given as `istockAcksFiles`; AcksBuilder.PickIstockAcks
		// applies the one shared content test, so the browser and a batch
		// run can never disagree about what counts as an acks file. It runs
		// AFTER run.moduleCode is resolved above, so a filename naming a
		// DIFFERENT module can be warned about. `istockAcksText` remains
		// supported for callers that already know which file they hold.
		// Data flag: …istock_acks_file.detect · Env toggle: ISTOCKDETECT_OFF
		let acksText = istockAcksText;
		if (acksText == null && istockAcksFiles?.length) {
			acksText = AcksBuilder.PickIstockAcks(istockAcksFiles, run)?.text ?? null;
		}
		run.istockAcks = AcksBuilder.ParseIstockAcks(acksText, run);

		// ---- media list ------------------------------------------------------
		if (mediaSource) {
			run.mediaItems = MediaListParser.ParseItems(mediaSource.mediaTable);
			for (const t of mediaSource.more ?? []) {
				const key = (x) => String(x?.url ?? "").trim() || String(x?.rowText ?? "").trim();
				const have = new Set(run.mediaItems.map(key));
				run.mediaItems.push(...MediaListParser.ParseItems(t).filter((x) => !key(x) || !have.has(key(x))));
			}
			run.mediaListFound = true;
		} else {
			run.AddNote("warn", "ModuleResolver",
				"No media list found — acknowledgements will hold the standing items plus per-lesson designer-media check lines only.");
		}

		// THE MEDIA LIST'S REPLACEMENT PICTURE: a row whose last column gives an iStock picture for its Shutterstock one («Shutterstock
		// replacement image»). Every place that names the old address names the new one. Data media_replacement; env STOCKSWAP_OFF.
		{
			const mr = DataService.Data.InputDocRules?.media_replacement;
			if (mr && mr.enabled !== false && run.mediaItems?.length && !(typeof process !== "undefined" && process.env && process.env[mr.env ?? "STOCKSWAP_OFF"])) {
				const swaps = [];
				for (const m of run.mediaItems) {
					const old = new RegExp(mr.old_address, "i").exec(String(m.url ?? "")), cells = String(m.rowText ?? "").split("║").map((x) => x.trim());
					const at = cells.findIndex((x) => old && x.includes(old[1])), next = at < 0 ? null : cells.slice(at + 1).map((x) => new RegExp(mr.new_address, "i").exec(x)?.[0]).find(Boolean);
					if (!next) continue;
					swaps.push([new RegExp(mr.any_old_address.replace("{id}", old[1]), "gi"), next]);
					Object.assign(m, { url: next, source: mr.source, rowText: m.rowText.replace(swaps[swaps.length - 1][0], () => next), links: [] });
				}
				if (swaps.length) {
					const put = (v) => {
						if (typeof v === "string") return /https?:/.test(v) ? swaps.reduce((s, [re, to]) => s.replace(re, () => to), v) : v;
						if (Array.isArray(v)) { for (let k = 0; k < v.length; k++) v[k] = put(v[k]); return v; }
						if (v && typeof v === "object") for (const k of ["text", "target", "rows", "links", "rowLinks"]) if (k in v) v[k] = put(v[k]);
						return v;
					};
					for (const b of wt.doc.blocks) put(b);
					run.AddNote("info", "ModuleResolver", `${swaps.length} Shutterstock picture(s) replaced by the iStock ones the Media List gives for them (media_replacement).`);
				}
			}
		}

		// THE WORDS BEFORE «[insert item N – hyperlink]» LINK TO MEDIA LIST ROW N: «a website [insert item 19 – hyperlink] – great
		// for …» links «a website» to row 19's address and drops the request. Data media_item_link_request; env MLITEMLINK_OFF.
		{
			const ml = DataService.Data.InputDocRules?.media_item_link_request;
			if (ml && ml.enabled !== false && run.mediaItems?.length
				&& !(typeof process !== "undefined" && process.env && process.env[ml.env ?? "MLITEMLINK_OFF"])) {
				const open = "\u{1f534}[RED TEXT]", close = "[/RED TEXT]\u{1f534}";
				const reqRe = new RegExp(ml.request_pattern, "iu");
				for (const b of wt.doc.blocks) {
					if (b.kind !== "para" || (b.links?.length ?? 0) > 0) continue;
					const t = String(b.text ?? "");
					const s = t.indexOf(open);
					if (s <= 0) continue;
					// the request may be split over several red runs that touch each other: read them as one
					let red = "";
					const spanRe = /^(?:\u{1f534}\[RED TEXT\]([^\u{1f534}]*?)\[\/RED TEXT\]\u{1f534})+/u;
					const sm = spanRe.exec(t.slice(s));
					if (!sm) continue;
					red = sm[0].split(open).join("").split(close).join("").replace(/\s+/g, " ").trim();
					const rm = reqRe.exec(red);
					if (!rm) continue;
					const words = t.slice(0, s).trim();
					if (!/\p{L}/u.test(words) || words.includes(open) || words.split(/\s+/).length > (ml.max_words ?? 12)) continue;
					const n = parseInt(rm[1], 10);
					const items = run.mediaItems;
					const item = items.find((x) => parseInt(String(x.itemNo ?? "").replace(/\D/g, ""), 10) === n) ?? null;
					const url = String(item?.url ?? "").trim();
					if (!/^https?:\/\//i.test(url)) continue;
					const tail = t.slice(s + sm[0].length);
					b.text = words + (tail && !/^\s/.test(tail) ? " " : "") + tail;
					// the link is the words, never the list marker the extractor keeps in front of them
					const lw = words.replace(/^[•·▪◦*-–]s*/u, "");
					b.links = [{ text: lw, target: url }];
					run.AddNote("info", "ModuleResolver", `Media List item ${n}: «${lw}» linked to its address (the writer's [insert item ${n} – link]).`);
				}
			}
		}

		// THE WRITER'S RED REPLACEMENT ADDRESS: «Unit Standard US27106 [link] [URL: …28090.pdf] (Version 4)» — the red address
		// typed straight after a link is the one to use, and the request is dropped. Data link_replacement_address; env LINKREPLACE_OFF.
		{
			const lr = DataService.Data.InputDocRules?.link_replacement_address;
			if (lr && lr.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[lr.env ?? "LINKREPLACE_OFF"])) {
				const open = "\u{1f534}[RED TEXT]", close = "[/RED TEXT]\u{1f534}";
				const urlRe = new RegExp(lr.request_pattern, "iu");
				for (const b of wt.doc.blocks) {
					if (b.kind !== "para" || !(b.links?.length)) continue;
					let t = String(b.text ?? "");
					const s = t.indexOf(open);
					if (s < 0) continue;
					const e = t.indexOf(close, s);
					if (e < 0) continue;
					const inner = t.slice(s + open.length, e);
					const um = urlRe.exec(inner);
					if (!um) continue;
					// the link it replaces is the last one whose words end right before the red span
					const before = t.slice(0, s).replace(/[\s*_]+$/u, "");
					const link = [...b.links].reverse().find((l) => l?.text && before.endsWith(String(l.text).replace(/[\s*_]+$/u, "")));
					if (!link) continue;
					link.target = um[1];
					const rest = (inner.slice(0, um.index) + inner.slice(um.index + um[0].length)).replace(/\s+/g, " ").trim();
					// what else the writer typed in the red span stays, as plain words
					b.text = t.slice(0, s) + (rest ? " " + rest + " " : " ") + t.slice(e + close.length).replace(/^\s+/, "");
					run.AddNote("info", "ModuleResolver", `«${link.text}» linked to the writer's red replacement address ${um[1]}.`);
				}
			}
		}

		// WT pagination trustworthy? (drives acks evidence rule 2)
		run.pageRecordsUsable = Math.max(...wt.doc.blocks.map((b) => b.wtPage ?? 1))
			>= DataService.Data.InputDocRules.wt_page_tracking.min_pages_for_trust;
		// the Writers Template's pasted pictures (name → { bytes, sha, alt }) — the image path reads them by the picture line's name
		run.pastedPictures = wt.doc.pictures ?? null;

		// ---- trim front-matter; exclude an embedded media table --------------
		// In a COMBINED docx the media table's PREAMBLE (the red
		// "MEDIA LIST" heading, the "Please supply details…" instruction and the
		// copyright-clearance bullet) goes with the table — it is the template's
		// own instructions, never content. Data media_list_preamble; env MLPREAMBLE_OFF.
		// The table to trim around is the WT's OWN embedded media table — when a
		// SEPARATE Media List docx is also uploaded (AGH1007: both files), the
		// mediaSource is that other document and the combined WT's own copy of
		// the table (with its preamble and checklist) would otherwise stay in
		// the content stream.
		const trimmed = DocxExtractor.TrimFrontMatter(wt.doc.blocks, normaliser, run);
		// A title the writer typed as an instruction in the trimmed front matter ("[Insert title H1: …]",
		// ARFUN01) is kept for PageAssembler's title fallback. Data header.title_split.title_instruction; env TITLEINSTR_OFF.
		{
			const ti = DataService.Data.EmitTemplates.header?.title_split?.title_instruction;
			if (ti && ti.enabled !== false && ti.pattern && trimmed.length
				&& !(typeof process !== "undefined" && process.env && process.env[ti.env ?? "TITLEINSTR_OFF"])) {
				const cut = wt.doc.blocks.indexOf(trimmed[0]);
				const re = new RegExp(ti.pattern, "i");
				for (const b of wt.doc.blocks.slice(0, cut > 0 ? cut : 0)) {
					const t = String(b.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\s+/g, " ").trim();
					const m = re.exec(t);
					if (m && m[1].trim()) { run.metadata = run.metadata ?? {}; run.metadata.titleInstruction = m[1].trim(); break; }
				}
			}
		}
		const wtTable = (mediaSource && trimmed.includes(mediaSource.mediaTable.block))
			? mediaSource.mediaTable.block
			: (MediaListParser.FindMediaTable(trimmed)?.block ?? null);
		run.wtBlocks = DocxExtractor.TrimMediaListPreamble(trimmed, wtTable, run, normaliser,
			mediaSource?.mediaTable.block ?? null);
		// Every FURTHER media table that carries the template's own media-list preamble (a phrase hit within
		// max_blocks before it) is trimmed the same way: MXEX101 pastes the section after several lessons, which
		// would otherwise open phantom pages. A media table with no such preamble (a journal's media list) stays. Data
		// media_list_preamble.repeat_tables; env MLREPEAT_OFF.
		{
			const mlCfg = DataService.Data.InputDocRules.media_list_preamble;
			const rt = mlCfg?.repeat_tables;
			if (rt && rt.enabled !== false && mlCfg.enabled !== false
				&& !(typeof process !== "undefined" && process.env && (process.env[rt.env ?? "MLREPEAT_OFF"] || process.env.MLPREAMBLE_OFF))) {
				const exact = (mlCfg.phrases_exact ?? []).map((p) => Utils.Fold(String(p)));
				const contains = (mlCfg.phrases_contains ?? []).map((p) => Utils.Fold(String(p)));
				const fold = (b) => Utils.Fold(String(b?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/[*_]+/g, ""));
				const isPhrase = (b) => b?.kind === "para" && !!fold(b) && (exact.includes(fold(b)) || contains.some((p) => fold(b).includes(p)));
				let n = 0;
				for (let k = 0; k < (rt.max_tables ?? 8); k++) {
					const t = MediaListParser.FindMediaTable(run.wtBlocks)?.block ?? null;
					if (!t) break;
					const i = run.wtBlocks.indexOf(t);
					let hit = false;
					for (let q = i - 1; q >= Math.max(0, i - (mlCfg.max_blocks ?? 8)); q--) if (isPhrase(run.wtBlocks[q])) { hit = true; break; }
					if (!hit) break;
					run.wtBlocks = DocxExtractor.TrimMediaListPreamble(run.wtBlocks, t, run, normaliser, t);
					n++;
				}
				if (n) run.AddNote("info", "ModuleResolver",
					`${n} further media table(s) with the template's own media-list preamble trimmed from the content (media_list_preamble.repeat_tables).`);
			}
		}
		// the template's submission checklist leaves the content wherever the tail rule missed it.
		// Data media_list_preamble.submission_checklist; env CHECKLIST_OFF.
		run.wtBlocks = DocxExtractor.DropSubmissionChecklist(run.wtBlocks, run);

		return { ok: true, wt, mediaSource };
	};

	/**
	 * Derives a coarse "phase" (year-level band) key from a module code.
	 *
	 * WHY: used to find the matching phase-group bucket in the
	 * Majority+Deviations registry (registry _meta.module_code_to_level)
	 * when a module's series has never been seen before — see
	 * #resolveFromMajority below, which is this method's only caller.
	 *
	 * HOW: "FUN" anywhere in the code (case-insensitive) means the
	 * Fundamentals track; "ECH" means the Early-Childhood track; those
	 * letter infixes OVERRIDE the normal digit-based rule below. Otherwise,
	 * take the code's run of digits: 4 digits means an NCEA (senior
	 * secondary) module; 3 digits uses the FIRST digit as the phase number
	 * (e.g. "212" → "2xx"), except a leading "5" which also means NCEA;
	 * anything else (no digits found) returns "unknown".
	 *
	 * @param {string} code - module code, e.g. "ENGC212" or "HPFUN101"
	 * @returns {string} e.g. "3xx" | "FUN" | "ECH" | "NCEA" | "unknown"
	 */
	static PhaseKeyFor(code) {
		if (/FUN/i.test(code)) return "FUN";
		if (/ECH/i.test(code)) return "ECH";
		const digits = code.match(/(\d{2,4})/)?.[1] ?? "";
		if (digits.length === 4) return "NCEA";
		if (digits.length === 3) {
			const h = digits[0];
			return h === "5" ? "NCEA" : `${h}xx`;
		}
		return "unknown";
	};

	/**
	 * Walks the registry for a code: exact member first, then the base
	 * whose code prefixes the module, then that base's nearest level.
	 *
	 * WHY TWO PASSES: an exact member match is authoritative — the registry
	 * was built by cataloguing real, already-converted modules, so if the
	 * code is literally listed we trust that entry completely. Only when
	 * the code has never been seen before do we fall back to guessing its
	 * home from the shared letter+digit PREFIX of an existing base (e.g. a
	 * brand-new "ENGC215" inherits from the "ENGC2" base because no module
	 * called exactly "ENGC215" exists yet, but other "ENGC2xx" modules do).
	 *
	 * RETURN SHAPE (consumed by Resolve — a concrete example):
	 * {
	 *   subjectName: "English",
	 *   subject:     { subject_rules: {...}, bases: {...} },
	 *   baseName:    "ENGC2",
	 *   base:        { base_rules: {...}, levels: {...} },
	 *   levelName:   "215" | null,
	 *   level:       { delta: {...}, members: [...] } | null,
	 *   exactMember: true | false   // false = found via the prefix/sibling guess, not a listed member
	 * }
	 *
	 * @param {string} code - module code to look up, e.g. "ENGC215"
	 * @param {Object} REG - the loaded Style_Anchor_Registry.json
	 * @returns {Object|null} location info as above, or null when even the
	 *          base prefix can't be matched (Resolve then falls back
	 *          further, to #resolveFromMajority)
	 */
	/**
	 * Returns a tester for the registry's "unknown literal" markers (the
	 * mined "n/a" strings — see _meta.universal_fields). null / real values
	 * are never unknown; matching is case/whitespace-tolerant.
	 *
	 * @param {Object} uf - the _meta.universal_fields config block
	 * @returns {Function} (value) => boolean
	 */
	static #unknownTester(uf) {
		const unknown = new Set((uf?.unknown_literals ?? ["n/a"]).map((s) => s.toLowerCase()));
		return (v) => typeof v === "string" && unknown.has(v.trim().toLowerCase());
	};

	/**
	 * Overlays one registry tier's rule block onto the resolving rules —
	 * the cascade's merge step. With a universal_fields config supplied
	 * (uf non-null), any field holding an unknown literal — or a PATTERN
	 * object any of whose sub-values is one — is SKIPPED, so the value the
	 * higher tiers (ultimately defaults) supplied stays in place instead of
	 * being buried under mining junk. With uf null (config absent or env
	 * SKELDEFAULT_OFF), this is exactly the plain
	 * Object.assign(target, structuredClone(block)) walk.
	 *
	 * @param {Object} target - the rules object being resolved (mutated)
	 * @param {Object|null|undefined} block - the tier's rule block
	 * @param {Object|null} uf - _meta.universal_fields, or null to disable
	 * @returns {number} how many fields were skipped as unknown literals
	 */
	/**
	 * The year band the module's OWN code names ("1-3", "4-6", … or "combo"), read while the
	 * rules are still resolved from the module itself. A module whose level is in the library
	 * takes that level's band (with every template-attribute rule SkeletonBuilder applies); a
	 * module resolved from a sibling of another level takes the band of its own level digit.
	 * Data: Emit_Templates.reference_module.own_year_band. Env toggle: REFOWNBAND_OFF.
	 * @param {ConversionRun} run
	 * @returns {string|null} the band, or null when the rule is off or names none
	 */
	static #ownYearBand(run) {
		const cfg = DataService.Data.EmitTemplates?.reference_module?.own_year_band;
		if (!cfg || cfg.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env.REFOWNBAND_OFF)) return null;
		let band = SkeletonBuilder.ResolveTemplatePhase(run, { quiet: true }) || null;
		const tpp = DataService.Data.EmitTemplates?.skeleton?.template_phase_presets ?? {};
		const code = String(run.moduleCode || "");
		const own = code.match(new RegExp(tpp.code_pattern ?? "^([A-Z]+)([1-5])\\d{2}$"));
		const home = /level ([A-Z]+)(\d)/.exec(run.resolutionPath || "");
		const digitIsLevel = !(cfg.digit_is_not_level_prefixes ?? []).some((p) => code.startsWith(p));
		if (own && home && home[1] === own[1] && home[2] !== own[2] && digitIsLevel
			&& !(tpp.preserve_values ?? ["combo"]).includes(band)) {
			band = (tpp.by_level_digit ?? {})[own[2]] ?? band;
		}
		return band;
	}

	/**
	 * A chosen reference module hands down its page structure, never its year band: the
	 * <html template="…"> attribute and every band-keyed value follow the module's own level
	 * (a Years 1–3 module built from a Years 4–6 reference stays a Years 1–3 page). Where the
	 * reference's subject has a convention group for the module's own band, the band-keyed
	 * conventions follow that group too; otherwise they stay the reference's.
	 * @param {ConversionRun} run - rules already re-resolved from the reference module
	 * @param {string|null} ownBand - the value #ownYearBand read before the re-resolve
	 */
	static #keepOwnYearBand(run, ownBand) {
		const rules = run.resolvedRules;
		if (!ownBand || !rules || rules.template_phase === ownBand) return;
		const refBand = rules.template_phase;
		run.ownYearBand = ownBand;
		const key = run.subjectName ? `${run.subjectName}|${ownBand}` : null;
		const hasGroup = key && DataService.Data.ConventionRegistry?.groups?.[key];
		if (hasGroup) {
			rules.template_phase = ownBand;
			run.groupKey = key;
		}
		run.AddNote("info", "ModuleResolver",
			`Year band "${ownBand}" kept from ${run.moduleCode ?? "the module"}'s own level — the reference module's "${refBand}" is not handed down`
			+ (hasGroup ? ` (band conventions from group ${key}).` : ` (no ${key ?? "own-band"} convention group — the reference's band conventions stand).`));
	}

	static #overlayRules(target, block, uf, tierName = "") {
		const src = structuredClone(block ?? {});
		// A PATTERN field listed in _meta.pattern_field_merge merges per key on the listed tiers: a level delta
		// names only the keys where the level differs from its base, so {lesson: …} keeps the base's final-page
		// form instead of erasing it. Every other field and tier overlays whole. Env PATTERNMERGE_OFF.
		const pm = DataService.Data.StyleRegistry?._meta?.pattern_field_merge;
		const pmOn = pm && pm.enabled !== false && (pm.tiers ?? []).includes(tierName)
			&& !(typeof process !== "undefined" && process.env && process.env[pm.env || "PATTERNMERGE_OFF"]);
		const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);
		const put = (k, v) => {
			target[k] = pmOn && (pm.fields ?? []).includes(k) && isObj(v) && isObj(target[k]) ? { ...target[k], ...v } : v;
		};
		if (!uf) { for (const [k, v] of Object.entries(src)) put(k, v); return 0; }
		const isU = this.#unknownTester(uf);
		let skipped = 0;
		for (const [k, v] of Object.entries(src)) {
			if (isU(v) || (v && typeof v === "object" && !Array.isArray(v)
				&& Object.values(v).some(isU))) { skipped++; continue; }
			put(k, v);
		}
		return skipped;
	};

	static #findInRegistry(code, REG) {
		const upper = code.toUpperCase();
		// A base row may carry its own env toggle (`env`) — set, the row is skipped in both
		// passes, exactly as if it were absent (the FRFUN row, FRFUNROW_OFF). A row without `env` is unaffected.
		const rowOff = (base) => !!base?.env && typeof process !== "undefined" && !!process.env && !!process.env[base.env];

		// pass 1 — exact membership (authoritative). A member matches when
		// it equals the code, or is the code plus a file suffix (the
		// registry keeps oddities like "ARWHA.html" as members).
		for (const [subjectName, subject] of Object.entries(REG)) {
			if (subjectName.startsWith("_") || subjectName === "defaults") continue;
			for (const [baseName, base] of Object.entries(subject.bases ?? {})) {
				if (rowOff(base)) continue;
				for (const [levelName, level] of Object.entries(base.levels ?? {})) {
					const isMember = (level.members ?? []).some((m) => {
						const mu = m.toUpperCase();
						return mu === upper || mu === `${upper}.HTML`;
					});
					if (isMember) {
						return { subjectName, subject, baseName, base, levelName, level, exactMember: true };
					}
				}
			}
		}

		// pass 2 — longest base prefix match, then nearest level by the
		// code's hundreds digit (a new module inherits its level sibling)
		let best = null;
		for (const [subjectName, subject] of Object.entries(REG)) {
			if (subjectName.startsWith("_") || subjectName === "defaults") continue;
			for (const [baseName, base] of Object.entries(subject.bases ?? {})) {
				if (rowOff(base)) continue;
				if (upper.startsWith(baseName.toUpperCase())
					&& (!best || baseName.length > best.baseName.length)) {
					best = { subjectName, subject, baseName, base };
				}
			}
		}
		if (!best) return null;

		// nearest level: same leading digit of the numeric part, else the
		// highest level present (most-recent practice)
		const digit = upper.match(/(\d)/)?.[1];
		const levels = Object.entries(best.base.levels ?? {});
		let chosen = levels.find(([name]) => digit && name.endsWith(digit));
		if (!chosen && levels.length) chosen = levels[levels.length - 1];
		return {
			...best,
			levelName: chosen?.[0] ?? null,
			level: chosen?.[1] ?? null,
			exactMember: false,
		};
	};

	/**
	 * Majority master-instructions fallback for a brand-new series:
	 * find the subject whose bases share the code's letter prefix, then the
	 * phase group matching the code's level, and adopt master_instructions
	 * (per that registry's rule 1).
	 *
	 * WHEN THIS RUNS: only when #findInRegistry found NOTHING — not even a
	 * base whose prefix matches the code — meaning this is an entirely new
	 * series the Style Anchor Registry has never recorded. Rather than
	 * fall straight to bare global defaults, we consult the SEPARATE
	 * Majority+Deviations registry, which answers a different question:
	 * "if we don't know this series specifically, what do MOST modules in
	 * this subject/phase do?"
	 *
	 * TWO-PASS LOOKUP:
	 *  1. find which SUBJECT recognises a series sharing this code's letter
	 *     prefix (in any phase) — that tells us which subject's rules to use;
	 *  2. within that subject, prefer the PHASE group matching this code's
	 *     level (via PhaseKeyFor above); fall back to any phase that knows
	 *     the prefix if the preferred phase has no master_instructions.
	 * Then (rule 2, the important one): if that phase group ALSO records
	 * specific deviations for a series sharing the prefix, those override
	 * the plain majority — a new module in an EXISTING series should match
	 * its own siblings, not just "most modules everywhere in this
	 * subject/phase".
	 *
	 * @param {string} code - module code with no exact/base registry match
	 * @param {ConversionRun} [run] - for surfacing an info note when a
	 *                        series-specific deviation was applied
	 * @returns {Object|null} { rules: {...}, path: "majority Subject / Phase" }
	 *          describing what was applied and why, or null when no subject
	 *          in the whole registry recognises even the letter prefix
	 */
	static #resolveFromMajority(code, run) {
		const MAJ = DataService.Data.MajorityRegistry;
		const prefix = code.match(/^[A-Z]+/)?.[0] ?? "";
		if (!prefix) return null;

		// the module's phase, mapped to the registry's phase-group naming
		// ("Phase 1 (Years 1-3)", "Fundamentals", "NCEA", …)
		const phaseKey = this.PhaseKeyFor(code);
		const phaseNameStart = {
			"1xx": "Phase 1", "2xx": "Phase 2", "3xx": "Phase 3", "4xx": "Phase 4",
			"NCEA": "NCEA", "FUN": "Fundamentals", "ECH": "Early",
		}[phaseKey] ?? null;

		// pass 1 — find the subject that knows a series sharing this letter
		// prefix (in ANY phase): that tells us which subject's majority to use
		let subjectHit = null;
		for (const [subjectName, subject] of Object.entries(MAJ)) {
			if (subjectName.startsWith("_")) continue;
			for (const phase of Object.values(subject)) {
				if (!phase?.series_deviations) continue;
				if (Object.keys(phase.series_deviations).some(
					(s) => prefix.startsWith(s) || s.startsWith(prefix))) {
					subjectHit = { subjectName, subject };
					break;
				}
			}
			if (subjectHit) break;
		}
		if (!subjectHit) return null;

		// pass 2 — inside that subject, prefer the phase group matching the
		// module's level; else any phase that knows the series prefix
		const { subjectName, subject } = subjectHit;
		let phaseName = phaseNameStart
			? Object.keys(subject).find((p) => p.startsWith(phaseNameStart)) : null;
		if (!phaseName || !subject[phaseName]?.master_instructions) {
			phaseName = Object.keys(subject).find((p) => subject[p]?.master_instructions
				&& Object.keys(subject[p].series_deviations ?? {}).some(
					(s) => prefix.startsWith(s) || s.startsWith(prefix)));
		}
		if (!phaseName) return null;

		const phase = subject[phaseName];
		const rules = structuredClone(phase.master_instructions);

		// rule 2 (the most important): an EXISTING series' next module keeps
		// that series' recorded deviations — sibling consistency beats majority
		for (const [series, dev] of Object.entries(phase.series_deviations ?? {})) {
			if (prefix.startsWith(series) || series.startsWith(prefix)) {
				Object.assign(rules, structuredClone(dev));
				run?.AddNote("info", "ModuleResolver",
					`${code}: applied series deviations for ${series} over the ${subjectName} / ${phaseName} majority.`);
				break;
			}
		}
		return { rules, path: `majority ${subjectName} / ${phaseName}` };
	};
}

// Node export hook; browsers ignore it.
if (typeof module !== "undefined") module.exports = { ModuleResolver };
