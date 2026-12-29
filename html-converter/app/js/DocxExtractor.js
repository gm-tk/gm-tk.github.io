/**
 * DocxExtractor.js
 * ===========================================================================
 * WHAT THIS FILE DOES:
 * Turns an unzipped Writers Template .docx into the converter's intermediate
 * form: an ordered list of content BLOCKS (paragraphs + tables), each
 * carrying (a) the marker-text string the tag pipeline reads, and (b)
 * metadata the emitters need (hyperlink targets, WT page number, list info).
 *
 * THE KEY IDEA (why this file makes everything else safe):
 * The raw docx still carries the writers' red colouring as w:color runs
 * (ff0000 / ee0000 in the real templates). We re-wrap red runs in the
 * exact 🔴[RED TEXT] … [/RED TEXT]🔴 markers, and tables in the exact
 * ┌─── TABLE ─── │ … ║ … └─── END TABLE ─── lines, that the rest of the
 * pipeline reads. Everything downstream of this file therefore works on
 * one uniform marker-text form, whatever document was uploaded.
 *
 * WHY A HAND-ROLLED XML WALK (and not DOMParser):
 * OOXML from Word is machine-generated and extremely regular; a ~40-line
 * token walker covers everything we read (w:p, w:r, w:t, w:color, w:b,
 * w:i, w:hyperlink, w:tbl/tr/tc, w:br, w:lastRenderedPageBreak, w:numPr).
 * It also runs identically in the browser and under Node, so the ingest
 * layer can be tested end-to-end.
 *
 * DATA THIS FILE READS:
 * Input_Doc_Rules.json — red hex values, marker strings, table markers,
 * formatting markers, MTK signature, content-start rule. NO input-shape
 * knowledge is hard-coded here.
 *
 * WHEN TO WORK HERE:
 * Only if Word itself changes how it stores something. New red shade,
 * new boilerplate, new media-table heading → edit Input_Doc_Rules.json.
 * ===========================================================================
 */

/**
 * A Word EQUATION ships as MathML, the form that renders in MTK. A Word equation is not a w:r
 * run: it lives in an <m:oMath> (inline) or <m:oMathPara> (its own line) BESIDE the runs of a
 * w:p, so the run walk below never sees it and without this every equation would silently
 * vanish from the page. This converter works over a PLAIN-OBJECT XML TREE (OmmlMathml.Tree),
 * because the extractor is regex-based; it only ever touches childNodes / nodeType / localName
 * / textContent / getAttribute. An OMML element it does not recognise is recursed into as an
 * <mrow> and counted in stats.unknownElements — never dropped.
 * Data Input_Doc_Rules.math; env MATHML_OFF (in DocxExtractor.#parseParagraph).
 */
class OmmlMathml {
	constructor() {
		this.MATH_NS = "http://www.w3.org/1998/Math/MathML";
		this.stats = { equations: 0, unknownElements: {} };
	}

	/** Convert one <m:oMath> element (a Tree node) into a complete `<math>…</math>` string. */
	convert(oMathEl) {
		const body = this._seq(oMathEl);
		this.stats.equations++;
		return '<math xmlns="' + this.MATH_NS + '">' + body + "</math>";
	}

	/** Parse an OMML XML fragment (one <m:oMath>…</m:oMath>) into a plain-object node tree. */
	static Tree(xml) {
		const root = { nodeType: 1, localName: "#root", attrs: {}, childNodes: [], parent: null };
		let cur = root;
		const TOK = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*(\/?)>|([^<]+)/g;
		const ATTR = /([\w:.-]+)\s*=\s*"([^"]*)"/g;
		const decode = (s) => s.replace(/&(amp|lt|gt|quot|apos|#x[0-9A-Fa-f]+|#\d+);/g, (m, e) => {
			if (e === "amp") return "&"; if (e === "lt") return "<"; if (e === "gt") return ">";
			if (e === "quot") return '"'; if (e === "apos") return "'";
			return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
		});
		const mk = (name, attrs, parent) => {
			const el = { nodeType: 1, localName: name.includes(":") ? name.slice(name.lastIndexOf(":") + 1) : name,
				attrs, childNodes: [], parent,
				getAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n) ? this.attrs[n] : null; } };
			Object.defineProperty(el, "textContent", { get() {
				return this.childNodes.map((k) => k.nodeType === 3 ? k.textContent : k.textContent).join("");
			} });
			return el;
		};
		let m;
		while ((m = TOK.exec(xml)) !== null) {
			if (m[1] !== undefined) { if (cur.parent) cur = cur.parent; continue; }   // close
			if (m[2] !== undefined) {
				const attrs = {}; let a;
				while ((a = ATTR.exec(m[3] || "")) !== null) attrs[a[1]] = decode(a[2]);
				const el = mk(m[2], attrs, cur);
				cur.childNodes.push(el);
				if (!m[4]) cur = el;                                             // open (not self-closed)
				continue;
			}
			if (m[5] !== undefined) cur.childNodes.push({ nodeType: 3, textContent: decode(m[5]) });
		}
		return root;
	}

	/** The row's runs, a word cut in two by a tracked change made one run again (Input_Doc_Rules math.joined_words; env MATHWORDS_OFF). */
	_joinedRuns(kids) {
		const c = DataService.Data.InputDocRules?.math?.joined_words;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "MATHWORDS_OFF"])) return kids;
		const flat = [];
		const open = (el) => {
			if (el.localName === "sdt" || el.localName === "sdtContent" || el.localName === "ins") for (const k of this._elementChildren(el)) open(k);
			else if (el.localName !== "del" && el.localName !== "sdtPr") flat.push(el);
		};
		for (const k of kids) open(k);
		const textOf = (el) => el.localName === "r" && !(this._childByName(el, "rPr") && this._childByName(this._childByName(el, "rPr"), "nor"))
			? this._childrenByName(el, "t").map((t) => t.textContent).join("") : null;
		const L = /\p{L}/u, names = c.function_names ?? [], out = [];
		let joined = false;
		for (const el of flat) {
			const prev = out[out.length - 1], a = prev ? (prev.joinedText ?? textOf(prev)) : null, b = textOf(el);
			const word = a && b ? (/\p{L}+$/u.exec(a)?.[0] ?? "") + (/^\p{L}+/u.exec(b)?.[0] ?? "") : "";
			const next = flat[flat.indexOf(el) + 1], ahead = b + (next ? textOf(next) ?? "" : "");
			if (a && b && L.test(a.slice(-1)) && L.test(b[0]) && /\p{L}{3,}/u.test(`${a} ${ahead}`) && word.length + (ahead.length - b.length) >= 3
				&& !names.some((n) => a.endsWith(n) || b.startsWith(n))) {
				const twice = a.slice(-1) !== b[0] && a.slice(-1).toLowerCase() === b[0].toLowerCase();
				out[out.length - 1] = { nodeType: 1, localName: "r", childNodes: [], joinedText: a + (twice ? b.slice(1) : b) };
				joined = true;
			} else out.push(el);
		}
		return joined ? out : kids;
	}

	_seq(node) {
		const kids = this._joinedRuns(this._elementChildren(node)); let out = "";
		for (let i = 0; i < kids.length; i++) out += this._element(kids[i]);
		return out;
	}
	_row(node) { return "<mrow>" + this._seq(node) + "</mrow>"; }
	_rowOf(node, name) { const el = this._childByName(node, name); return el ? this._row(el) : "<mrow></mrow>"; }

	_element(el) {
		const name = el.localName;
		if (OmmlMathml.SKIPPED[name]) return "";
		switch (name) {
			case "r":        return this._run(el);
			case "t":        return this._tokensToMathml(this._tokenise(el.textContent || ""));
			case "f":        return this._fraction(el);
			case "d":        return this._delimiter(el);
			case "sSup":     return "<msup>" + this._rowOf(el, "e") + this._rowOf(el, "sup") + "</msup>";
			case "sSub":     return "<msub>" + this._rowOf(el, "e") + this._rowOf(el, "sub") + "</msub>";
			case "sSubSup":  return "<msubsup>" + this._rowOf(el, "e") + this._rowOf(el, "sub") + this._rowOf(el, "sup") + "</msubsup>";
			case "sPre":     return "<mmultiscripts>" + this._rowOf(el, "e") + "<mprescripts/>" + this._rowOf(el, "sub") + this._rowOf(el, "sup") + "</mmultiscripts>";
			case "rad":      return this._radical(el);
			case "nary":     return this._nary(el);
			case "func":     return "<mrow>" + this._rowOf(el, "fName") + "<mo>&#x2061;</mo>" + this._rowOf(el, "e") + "</mrow>";
			case "bar":      return this._bar(el);
			case "acc":      return this._accent(el);
			case "groupChr": return this._groupChr(el);
			case "limLow":   return "<munder>" + this._rowOf(el, "e") + this._rowOf(el, "lim") + "</munder>";
			case "limUpp":   return "<mover>" + this._rowOf(el, "e") + this._rowOf(el, "lim") + "</mover>";
			case "m":        return this._matrix(el);
			case "eqArr":    return this._eqArray(el);
			case "oMath":    return this._seq(el);
			case "br":       return "";
			case "ins":      return this._seq(el);
			case "del":      return "";
			case "e": case "num": case "den": case "lim": case "sub": case "sup": case "deg": case "fName":
			case "box": case "borderBox": case "phant":
				return this._row(el);
			default:
				this.stats.unknownElements[name] = (this.stats.unknownElements[name] || 0) + 1;
				return this._row(el);
		}
	}

	_run(rEl) {
		if (rEl.joinedText !== undefined) return this._tokensToMathml(this._tokenise(rEl.joinedText));
		let text = "";
		const kids = this._elementChildren(rEl);
		for (let i = 0; i < kids.length; i++) {
			const name = kids[i].localName;
			if (name === "t") text += kids[i].textContent || "";
			else if (name === "br" || name === "tab") text += " ";
		}
		if (text === "") return "";
		const rPr = this._childByName(rEl, "rPr");
		if (rPr && this._childByName(rPr, "nor")) return "<mtext>" + this._escapeText(text) + "</mtext>";
		return this._tokensToMathml(this._tokenise(text));
	}
	_fraction(fEl) {
		const type = this._propVal(fEl, "fPr", "type");
		const num = this._rowOf(fEl, "num"), den = this._rowOf(fEl, "den");
		if (type === "lin") return "<mrow>" + num + "<mo>/</mo>" + den + "</mrow>";
		if (type === "noBar") return '<mfrac linethickness="0">' + num + den + "</mfrac>";
		return "<mfrac>" + num + den + "</mfrac>";
	}
	_delimiter(dEl) {
		const dPr = this._childByName(dEl, "dPr");
		const beg = this._attrOr(dPr, "begChr", "("), end = this._attrOr(dPr, "endChr", ")"), sep = this._attrOr(dPr, "sepChr", ",");
		const args = this._childrenByName(dEl, "e");
		let out = "<mrow>";
		if (beg !== "") out += "<mo>" + this._escapeText(beg) + "</mo>";
		for (let i = 0; i < args.length; i++) {
			if (i > 0 && sep !== "") out += "<mo>" + this._escapeText(sep) + "</mo>";
			out += this._row(args[i]);
		}
		if (end !== "") out += "<mo>" + this._escapeText(end) + "</mo>";
		return out + "</mrow>";
	}
	_radical(radEl) {
		const radPr = this._childByName(radEl, "radPr");
		const hidden = !!(radPr && this._childByName(radPr, "degHide"));
		const deg = this._childByName(radEl, "deg");
		const degBody = deg ? this._seq(deg) : "";
		if (hidden || degBody === "") return "<msqrt>" + this._rowOf(radEl, "e") + "</msqrt>";
		return "<mroot>" + this._rowOf(radEl, "e") + "<mrow>" + degBody + "</mrow></mroot>";
	}
	_nary(naryEl) {
		const naryPr = this._childByName(naryEl, "naryPr");
		const chr = this._attrOr(naryPr, "chr", "∫");
		const subHide = !!(naryPr && this._childByName(naryPr, "subHide"));
		const supHide = !!(naryPr && this._childByName(naryPr, "supHide"));
		const op = "<mo>" + this._escapeText(chr) + "</mo>";
		const beside = "∫∬∭∮".indexOf(chr) !== -1;
		const under = beside ? "msub" : "munder", over = beside ? "msup" : "mover", both = beside ? "msubsup" : "munderover";
		let head;
		if (subHide && supHide) head = op;
		else if (supHide) head = "<" + under + ">" + op + this._rowOf(naryEl, "sub") + "</" + under + ">";
		else if (subHide) head = "<" + over + ">" + op + this._rowOf(naryEl, "sup") + "</" + over + ">";
		else head = "<" + both + ">" + op + this._rowOf(naryEl, "sub") + this._rowOf(naryEl, "sup") + "</" + both + ">";
		return "<mrow>" + head + this._rowOf(naryEl, "e") + "</mrow>";
	}
	_bar(barEl) {
		const pos = this._propVal(barEl, "barPr", "pos");
		if (pos === "top") return '<mover accent="true">' + this._rowOf(barEl, "e") + "<mo>&#xAF;</mo></mover>";
		return '<munder accentunder="true">' + this._rowOf(barEl, "e") + "<mo>&#x5F;</mo></munder>";
	}
	_accent(accEl) {
		const chr = this._attrOr(this._childByName(accEl, "accPr"), "chr", "̂");
		return '<mover accent="true">' + this._rowOf(accEl, "e") + "<mo>" + this._escapeText(chr) + "</mo></mover>";
	}
	_groupChr(gEl) {
		const gPr = this._childByName(gEl, "groupChrPr");
		const chr = this._attrOr(gPr, "chr", "⏟");
		const pos = this._propVal(gEl, "groupChrPr", "pos");
		const tag = pos === "top" ? "mover" : "munder";
		return "<" + tag + ">" + this._rowOf(gEl, "e") + "<mo>" + this._escapeText(chr) + "</mo></" + tag + ">";
	}
	_matrix(mEl) {
		const rows = this._childrenByName(mEl, "mr"); let out = "<mtable>";
		for (let i = 0; i < rows.length; i++) {
			const cells = this._childrenByName(rows[i], "e"); out += "<mtr>";
			for (let c = 0; c < cells.length; c++) out += "<mtd>" + this._seq(cells[c]) + "</mtd>";
			out += "</mtr>";
		}
		return out + "</mtable>";
	}
	_eqArray(eqEl) {
		const rows = this._childrenByName(eqEl, "e"); let out = "<mtable>";
		for (let i = 0; i < rows.length; i++) out += "<mtr><mtd>" + this._seq(rows[i]) + "</mtd></mtr>";
		return out + "</mtable>";
	}

	/** Split a run's text into number / operator / word / space tokens (a number keeps its decimal point and thousands commas). */
	_tokenise(text) {
		text = OmmlMathml._foldMathAlpha(text);   // U+1D465 (math italic x) -> x before any per-unit walk
		const out = []; let i = 0;
		while (i < text.length) {
			const ch = text.charAt(i);
			if (OmmlMathml._isSpace(ch)) { out.push({ kind: "space", text: ch }); i++; }
			else if (OmmlMathml._isDigit(ch)) {
				let j = i + 1;
				while (j < text.length) {
					if (OmmlMathml._isDigit(text.charAt(j))) { j++; continue; }
					const sep = text.charAt(j);
					if ((sep === "." || sep === ",") && OmmlMathml._isDigit(text.charAt(j + 1))) { j += 2; continue; }
					break;
				}
				out.push({ kind: "number", text: text.slice(i, j) }); i = j;
			} else if (OmmlMathml.OPERATORS.indexOf(ch) !== -1) { out.push({ kind: "op", text: ch }); i++; }
			else {
				let j = i;
				while (j < text.length) {
					const c = text.charAt(j);
					if (OmmlMathml._isSpace(c) || OmmlMathml._isDigit(c) || OmmlMathml.OPERATORS.indexOf(c) !== -1) break;
					j++;
				}
				out.push({ kind: "word", text: text.slice(i, j) }); i = j;
			}
		}
		return out;
	}
	/** Tokens → MathML token elements: a single letter is a variable <mi>, a word is prose <mtext> (neighbouring words and
	 *  the spaces between them kept together), digits are <mn>, everything else <mo> — the human developers' convention. */
	_tokensToMathml(tokens) {
		const isProse = this._classifyWords(tokens); let out = "", buffer = "";
		const flush = () => { if (buffer !== "") { out += "<mtext>" + this._escapeText(this._protectEdgeSpaces(buffer)) + "</mtext>"; buffer = ""; } };
		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i];
			if (tok.kind === "space") { if (buffer !== "") buffer += " "; }
			else if (tok.kind === "word") {
				if (isProse[i]) buffer += tok.text;
				else { flush(); for (const c of tok.text) out += "<mi>" + this._escapeText(c) + "</mi>"; }   // by code point, never by UTF-16 unit
			} else if (tok.kind === "number") { flush(); out += "<mn>" + this._escapeText(tok.text) + "</mn>"; }
			else { flush(); out += "<mo>" + this._escapeText(tok.text) + "</mo>"; }
		}
		flush();
		return out;
	}
	/** one letter → a variable; 3+ → prose; exactly two → a variable pair unless a 3+-letter word sits one space away. */
	_classifyWords(tokens) {
		const prose = [];
		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i];
			if (tok.kind !== "word") { prose.push(false); continue; }
			if (tok.text.length === 1) { prose.push(false); continue; }
			if (tok.text.length >= 3) { prose.push(true); continue; }
			prose.push(this._hasPhraseNeighbour(tokens, i));
		}
		return prose;
	}
	_hasPhraseNeighbour(tokens, i) {
		const long = (t) => t && t.kind === "word" && t.text.length >= 3;
		const before = i >= 2 && tokens[i - 1].kind === "space" && long(tokens[i - 2]);
		const after = i + 2 < tokens.length && tokens[i + 1].kind === "space" && long(tokens[i + 2]);
		return before || after;
	}
	_elementChildren(node) {
		const out = []; const kids = (node && node.childNodes) ? node.childNodes : [];
		for (let i = 0; i < kids.length; i++) if (kids[i] && kids[i].nodeType === 1) out.push(kids[i]);
		return out;
	}
	_childByName(node, name) { const kids = this._elementChildren(node); for (let i = 0; i < kids.length; i++) if (kids[i].localName === name) return kids[i]; return null; }
	_childrenByName(node, name) { const kids = this._elementChildren(node), out = []; for (let i = 0; i < kids.length; i++) if (kids[i].localName === name) out.push(kids[i]); return out; }
	_val(el) {
		if (!el) return null;
		const raw = el.getAttribute("m:val") ?? el.getAttribute("w:val") ?? el.getAttribute("val");
		return (raw === null || raw === undefined || raw === "") ? null : raw;
	}
	_attrOr(propsEl, childName, fallback) {
		const child = this._childByName(propsEl, childName);
		if (!child) return fallback;
		const v = this._val(child);
		return (v === null || v === undefined) ? "" : v;
	}
	_propVal(el, propsName, childName) { const props = this._childByName(el, propsName); if (!props) return null; return this._val(this._childByName(props, childName)); }
	_protectEdgeSpaces(text) {
		return text.replace(/^ +/, (m) => " ".repeat(m.length)).replace(/ +$/, (m) => " ".repeat(m.length));
	}
	_escapeText(text) {
		return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/ /g, "&#xA0;");
	}
	static _isDigit(ch) { return ch >= "0" && ch <= "9"; }
	/** Mathematical Alphanumeric Symbols (U+1D400-U+1D7FF - Word's italic x, bold b, bold 3 ...) fold to the plain letter /
	 *  Greek letter / digit the human pages carry (<mi>x</mi>); MathML italicises a one-letter <mi> itself. Latin: 13 styles x 52
	 *  (A-Z, a-z); Greek: 5 styles x 58 (Alpha-Omega with U+03F4 at 17, nabla, alpha-omega with final sigma at 17, then the seven
	 *  symbol variants); digits: 5 styles x 10. Walks by code point, so a surrogate pair is never split. */
	static _foldMathAlpha(text) {
		if (!/\uD835/.test(text)) return text;   // the whole block sits on the D835 high surrogate
		let out = "";
		for (const ch of text) {
			const cp = ch.codePointAt(0);
			if (cp >= 0x1D400 && cp <= 0x1D6A3) { const k = (cp - 0x1D400) % 52; out += String.fromCharCode(k < 26 ? 65 + k : 97 + k - 26); }
			else if (cp >= 0x1D6A8 && cp <= 0x1D7CB) { const k = (cp - 0x1D6A8) % 58; out += k === 17 ? "ϴ" : k < 25 ? String.fromCharCode(0x391 + k) : k === 25 ? "∇" : k < 51 ? String.fromCharCode(0x3B1 + k - 26) : "∂ϵϑϰϕϱϖ"[k - 51]; }
			else if (cp >= 0x1D7CE && cp <= 0x1D7FF) out += String.fromCharCode(48 + (cp - 0x1D7CE) % 10);
			else out += ch;
		}
		return out;
	}
	/** Whitespace as Word writes it inside an equation (U+2008 / U+2009 / U+00A0 included via \s); U+200B is the only gap. */
	static _isSpace(ch) { return /\s/.test(ch) || ch === "​"; }
}
/** Characters that become <mo>; everything else non-digit / non-space is a letter (Greek, macrons, ℃ come through as <mi>). */
OmmlMathml.OPERATORS = "=+-−±×÷*/<>≤≥≠≈∝" + "→←↔⇒⇔"
	+ "·∙∘∅∆Δ∂" + "()[]{}|,;:!?%^~′″";
/** Word-only property elements: formatting MathML does not carry. */
OmmlMathml.SKIPPED = {
	ctrlPr: true, rPr: true, fPr: true, dPr: true, sSupPr: true, sSubPr: true, sSubSupPr: true, sPrePr: true, radPr: true,
	naryPr: true, funcPr: true, barPr: true, accPr: true, limLowPr: true, limUppPr: true, groupChrPr: true, mPr: true,
	mrPr: true, eqArrPr: true, boxPr: true, borderBoxPr: true, phantPr: true, argPr: true, oMathParaPr: true,
	bookmarkStart: true, bookmarkEnd: true, proofErr: true, lastRenderedPageBreak: true,
};

class DocxExtractor {
	// The equation registry: every converted <m:oMath> is stored here and its
	// index rides through the text stream as the sentinel U+E010 <id> U+E011 (a private-use
	// pair, like the hover sentinels U+E000/E001); PageAssembler / ManifestBuilder swap it
	// for the markup at the very end. Process-wide (a run never reads another run's ids).
	static #math = [];
	static #txbxMark = false;   // mark lifted text-box lines that hold a tab (paragraph.tab_run_table.box_columns)
	static MathRegister(html) { this.#math.push(String(html)); return this.#math.length - 1; }
	static MathSentinel(id) { return String.fromCharCode(0xE010) + id + String.fromCharCode(0xE011); }
	static MathReplace(text) {
		if (text == null) return text;
		const s = String(text);
		if (s.indexOf(String.fromCharCode(0xE010)) < 0) return s;
		return s.replace(/\uE010(\d+)\uE011/g, (m, id) => DocxExtractor.#math[+id] ?? "");
	}
	static MathRegistered() { return this.#math.length; }

	/** The superscript / subscript piece in the black text stream: its (trimmed) text between the sentinel pair
	 *  (superscript U+E020…U+E021, subscript U+E022…U+E023 — U+E010/E011 are the equation ids). An ORDINAL suffix (`st nd rd th`
	 *  straight after a digit) stays plain: the gold writes ordinals plain. `before` = the paragraph text so far. */
	static #vertWrap(p, before, rules) {
		const t = String(p.text ?? "");
		if (!t.trim()) return t;
		const cfg = rules.formatting_markers?.vert_align ?? {};
		// a lone punctuation mark in super / subscript is a Word slip (CEDO201 `ApiNate<sup>.</sup>` — the gold `ApiNate®`): plain
		if (!(cfg.content_pattern ? new RegExp(cfg.content_pattern, "u") : /[\p{L}\p{N}+\-−=°]/u).test(t)) return t;
		if (p.vert === "superscript" && new RegExp(cfg.ordinal_pattern ?? "^\\s*(?:st|nd|rd|th)\\s*$", "i").test(t) && /\d\s*$/.test(String(before))) return t;
		const [o, c] = p.vert === "superscript" ? ["\uE020", "\uE021"] : ["\uE022", "\uE023"];
		const lead = (t.match(/^\s*/) || [""])[0], tail = (t.match(/\s*$/) || [""])[0];
		return `${lead}${o}${t.trim()}${c}${tail}`;
	}

	/** The sentinels become <sup> / <sub> LAST (PageAssembler, beside MathReplace): inside an attribute value or the
	 *  <title> the plain text stays (a hover definition never receives markup); `plain` strips every sentinel (the .txt hand-off).
	 *  Unpaired leftovers are dropped. A text without sentinels comes back untouched. */
	static VertReplace(text, plain = false, cfg = null) {
		if (text == null) return text;
		const s = String(text);
		if (!/[\uE020-\uE023]/.test(s)) return s;
		const strip = (x) => x.replace(/[\uE020-\uE023]/g, "");
		if (plain) return strip(s);
		let out = s.replace(/(=")([^"]*)(")/g, (m, a, v, b) => (/[\uE020-\uE023]/.test(v) ? a + strip(v) + b : m))
			.replace(/<title>([\s\S]*?)<\/title>/g, (m, v) => `<title>${strip(v)}</title>`);
		// THE WHOLE-PHRASE GUARD. Neighbouring raised (lowered) runs are ONE
		// piece (joined across plain whitespace / a line break); a piece holding WORDS (data whole_phrase.word_pattern on its
		// text, or two or more typed spaces) was raised by accident \u2014 only its leading number / sign / short symbol
		// (lead_pattern) is raised, the rest stays at normal height (MXDI301 `10<sup>2</sup> (This is read \u2026)` = its gold);
		// with no such lead the whole piece stays plain (ART1002's raised sentences, MXFUN02 `3rd  Smokey`).
		const wp = cfg?.whole_phrase;
		if (wp && wp.enabled !== false) {
			out = out.replace(/\uE021((?:\s|<br\s*\/?>)*)\uE020/g, "$1").replace(/\uE023((?:\s|<br\s*\/?>)*)\uE022/g, "$1");
			const word = new RegExp(wp.word_pattern, "u"), lead = new RegExp(wp.lead_pattern, "u");
			const nb = cfg.needs_base, baseRe = nb?.enabled ? new RegExp(nb.base_pattern, "u") : null;
			// a raised piece right after a closed lowered (or raised) piece has its base — an ion's charge, CO₃²⁻. Data
			// vert_align.needs_base.after_index; env SUPAFTERSUB_OFF.
			const ai = nb?.after_index;
			const afterIdx = !!ai && ai.enabled !== false
				&& !(typeof process !== "undefined" && process.env && process.env[ai.env ?? "SUPAFTERSUB_OFF"]);
			const inlineTag = /<\/?(?:b|strong|i|em|u|span|a)\b[^>]*>$/i;
			out = out.replace(/([\uE020\uE022])([^\uE020-\uE023]*)([\uE021\uE023])/g, (m, o, body, c, at, all) => {
				// a raised / lowered piece needs a BASE right before it (x\u00B2, CO\u2082, 10\u207B\u00B9 \u2014 past inline tags only): one that opens a
				// line, a cell or a list item, or follows a space, is not an exponent or an index (ART1002 `<li>Maps</li>`,
				// MXDI301's cell line \u00AB10 raised to the 0 power\u00BB) \u2014 it stays at normal height. Data vert_align.needs_base.
				if (baseRe) {
					let before = all.slice(Math.max(0, at - 300), at), prev;
					do { prev = before; before = before.replace(inlineTag, ""); } while (before !== prev);
					if (!baseRe.test(before) && !(afterIdx && /[]$/.test(before))) return body;
				}
				const txt = body.replace(/<[^>]*>/g, " ");
				if (!word.test(txt) && !/\S {2,}\S/.test(body)) return m;
				const lm = body.match(lead);
				return lm && lm[0].trim() ? o + lm[0] + c + body.slice(lm[0].length) : body;
			});
		}
		out = out.replace(/\uE020([^\uE020-\uE023]*)\uE021/g, "<sup>$1</sup>").replace(/\uE022([^\uE020-\uE023]*)\uE023/g, "<sub>$1</sub>");
		return strip(out);
	}

	/** The underlined piece in the black text stream: each line of its (trimmed) text between the sentinel pair
	 *  U+E024 \u2026 U+E025, the surrounding whitespace kept outside (a line break never sits inside a pair). */
	static #underWrap(text) {
		const t = String(text ?? "");
		if (!t.trim()) return t;
		return t.split("\n").map((line) => {
			if (!line.trim()) return line;
			const lead = (line.match(/^\s*/) || [""])[0], tail = (line.match(/\s*$/) || [""])[0];
			return `${lead}\uE024${line.trim()}\uE025${tail}`;
		}).join("\n");
	}

	/** The underline sentinels become <u> LAST (PageAssembler, after VertReplace): neighbouring pairs separated only by
	 *  whitespace join into one; inside a heading (<h1>\u2013<h6>), an attribute value or the <title> the text stays plain (KB:
	 *  a heading carries no inline underline; a hover text never receives markup); a pair whose text spans a block
	 *  boundary stays plain; `plain` strips every sentinel (the .txt hand-off). A text without sentinels comes back
	 *  untouched. */
	static UnderReplace(text, plain = false, cfg = null) {
		if (text == null) return text;
		const s = String(text);
		if (!/[\uE024\uE025]/.test(s)) return s;
		const strip = (x) => x.replace(/[\uE024\uE025]/g, "");
		if (plain) return strip(s);
		let out = s.replace(/(=")([^"]*)(")/g, (m, a, v, b) => (/[\uE024\uE025]/.test(v) ? a + strip(v) + b : m))
			.replace(/<title>([\s\S]*?)<\/title>/g, (m, v) => `<title>${strip(v)}</title>`)
			.replace(/<(h[1-6])\b([^>]*)>([\s\S]*?)<\/\1>/gi, (m, t, at, v) => (/[\uE024\uE025]/.test(v) ? `<${t}${at}>${strip(v)}</${t}>` : m));
		// a link's own text never carries a <u> (the link is the underline: a writer link, a typed address, a button)
		out = out.replace(/(<a\b[^>]*>)([\s\S]*?)(<\/a>)/gi, (m, o, v, c) => (/[\uE024\uE025]/.test(v) ? o + strip(v) + c : m));
		// a block whose WHOLE text is underlined stays plain \u2014 a line of a soft-broken paragraph renders as its own block
		const bare = (x) => x.replace(/<[^>]*>/g, "").replace(/&[a-z#0-9]+;/gi, " ").replace(/[\s\p{P}\p{S}]+/gu, "");
		out = out.replace(/<(p|li|td|th)\b([^>]*)>((?:(?!<\/?(?:p|li|ul|ol|div|table|tr|td|th)\b)[\s\S])*?)<\/\1>/gi, (m, t, at, v) => {
			if (v.indexOf("\uE024") < 0) return m;
			const all = bare(strip(v));
			const under = (v.match(/\uE024[^\uE024\uE025]*\uE025/g) || []).map((x) => bare(strip(x))).join("");
			return all && under === all ? `<${t}${at}>${strip(v)}</${t}>` : m;
		});
		out = out.replace(/\uE025((?:\s|&nbsp;)*)\uE024/g, "$1");
		// a PHRASE (its text holds a space) that starts or ends inside a word is the writer's selection slip \u2014 \u00ABthe
		// d__ecimal number system__\u00BB \u2014 and takes the rest of that word; an underline inside one word (phonics letters
		// \u00ABdu__ck__s\u00BB, a digit of a number) has no space and stays exactly as typed. Data formatting_markers.underline.word_edges.
		if (cfg?.word_edges !== false) {
			out = out.replace(/([\p{L}\p{N}]+)\uE024([^\uE024\uE025<>]*\s[^\uE024\uE025]*)\uE025/gu, "\uE024$1$2\uE025")
				.replace(/\uE024([^\uE024\uE025]*\s[^\uE024\uE025<>]*)\uE025([\p{L}\p{N}]+)/gu, "\uE024$1$2\uE025");
		}
		const block = /<\/?(?:p|li|ul|ol|div|h[1-6]|td|th|tr|table|tbody|thead|section|br|hr)\b/i;
		// a pair whose text opens or closes an element it does not also close / open (a script span the language pass
		// wrapped across the pair's edge) stays plain \u2014 a <u> never mis-nests
		const balanced = (body) => {
			const stack = [];
			for (const t of body.matchAll(/<(\/?)([a-z][a-z0-9]*)\b[^>]*?(\/?)>/gi)) {
				const name = t[2].toLowerCase();
				if (t[3] || ["img", "br", "wbr", "hr", "input"].includes(name)) continue;
				if (!t[1]) stack.push(name);
				else if (stack.pop() !== name) return false;
			}
			return stack.length === 0;
		};
		out = out.replace(/\uE024([^\uE024\uE025]*)\uE025/g, (m, body) => (block.test(body) || !body.trim() || !balanced(body) ? body : `<u>${body}</u>`));
		return strip(out);
	}

	/**
	 * Extracts a complete docx into blocks + metadata.
	 *
	 * WHAT IT RETURNS:
	 * {
	 *   blocks:   [ paraBlock | tableBlock … ]   (document order)
	 *   rels:     Map(rId → external URL)
	 *   mtkFlag:  true when the MTK/TRR bilingual signature was seen
	 *   hasContentStart: true when a [TITLE BAR] red tag exists
	 * }
	 *
	 * BLOCK SHAPES (the contract every later stage relies on):
	 * paraBlock = {
	 *   kind: "para",
	 *   text:  "🔴[RED TEXT] [H2] [/RED TEXT]🔴**Learning Intentions**",
	 *   links: [ { text, target } ],   // resolved hyperlinks in this para
	 *   wtPage: 3,                     // Writers Template page number
	 *   list: "bullet" | "number" | null
	 * }
	 * tableBlock = {
	 *   kind: "table",
	 *   rows: [ [ cellText, cellText ] ],   // marker-text per cell
	 *   links: [ { text, target } ],        // hyperlinks anywhere in table
	 *   wtPage: 5,
	 *   text: "┌─── TABLE ───\n│ a ║ b\n└─── END TABLE ───"
	 * }
	 *
	 * @param {ZipReader} zip - opened docx archive
	 * @param {{name?: string, code?: string}} [opts] - the file name and module code, when the caller knows them (the nested-table reading is keyed on the code)
	 * @returns {Promise<Object>} extraction result as above
	 */
	static async Extract(zip, opts = {}) {
		const rules = DataService.Data.InputDocRules;

		// --- the three parts we read ------------------------------------
		// A TRACKED FORMATTING CHANGE keeps the run's (paragraph's, cell's …) PREVIOUS properties inside its own properties
		// element; every property below is read by matching the element anywhere in the run or paragraph, so those old
		// properties are removed first — the writer's document is its current formatting.
		// Data: Input_Doc_Rules.tracked_format_changes   Env toggle: TRACKEDFMT_OFF
		const documentXml = this.#unwrapMailLinks(this.#bracketBareOpener(this.#dropStruckCorrection(this.#dropTrackedFormatting(await zip.ReadText("word/document.xml"), rules), rules), rules), rules);
		// hyperlink targets live in the rels part, NOT the visible text —
		// the single most important extraction rule for the media list
		const relsXml = this.#unwrapMailLinks(zip.Has("word/_rels/document.xml.rels")
			? await zip.ReadText("word/_rels/document.xml.rels") : "", rules);
		// numbering.xml tells bullet vs numbered lists (optional part)
		const numberingXml = zip.Has("word/numbering.xml")
			? await zip.ReadText("word/numbering.xml") : "";
		// comments.xml carries native Word editor comments left by reviewers.
		// This is an OPTIONAL part of the .docx — most, but not all, Writers
		// Templates have it. Each comment is keyed by id → {author, text}; it
		// gets anchored to a specific content block later on, in
		// #parseDocument, by matching against the document.xml
		// commentRangeStart markers. We capture EVERY comment here regardless
		// of author — deciding WHICH authors' comments are worth showing (and
		// how to render them) happens further downstream, in ContentConverter.
		const commentsXml = zip.Has("word/comments.xml")
			? await zip.ReadText("word/comments.xml") : "";

		const rels = this.#parseRels(relsXml);
		// THE WRITER'S PASTED PICTURES (Input_Doc_Rules.pasted_pictures; env PASTEDPIC_OFF): every word/media entry's bytes and
		// SHA-256, and this document's rId → media name map, read once and carried on the rels map for the paragraph walk
		const pictures = await this.#readPictures(zip, relsXml, rules);
		if (pictures) Object.defineProperty(rels, "pictures", { value: pictures, enumerable: false });
		const numFormats = this.#parseNumbering(numberingXml);
		const comments = this.#parseComments(commentsXml);
		this.#ntOff = false;
		this.#ntSplit = false;
		let blocks = this.#parseDocument(documentXml, rels, numFormats, rules, comments);

		// --- document-level signals ---------------------------------------
		// MTK/TRR bilingual templates follow a separate pathway (data rule).
		// IMPORTANT: this is only the RAW signature signal — the heading
		// "MTK WRITERS TEMPLATE" also appears in standard templates'
		// front-matter (verified on OSAH401), so the unsupported decision is
		// made later by ConversionRun: signature AND module-code prefix
		// (Input_Doc_Rules.unsupported_pathways.also_requires_code_prefix).
		const signatures = rules.unsupported_pathways.map((u) => u.signature);
		let mtkFlag = false;
		for (const b of blocks.slice(0, 60)) {  // signature sits in the title block
			if (b.kind !== "para") continue;
			const folded = Utils.Fold(b.text);
			if (signatures.some((sig) => folded.includes(sig))) { mtkFlag = true; break; }
		}

		// A TABLE IN A TABLE CELL is read apart only in a bilingual module's file (Input_Doc_Rules.nested_tables.code_prefixes):
		// any other document that had one is read again the old way
		const ntPfx = rules?.nested_tables?.code_prefixes;
		const ntName = String(opts?.code || opts?.name || "").split(/[\\/]/).pop().toUpperCase();
		const ntKeep = !Array.isArray(ntPfx) ? true
			: ntName ? ntPfx.some((p) => new RegExp("(?:^|[^A-Z])" + String(p).toUpperCase() + "\\d").test(ntName)) : mtkFlag;
		if (this.#ntSplit && !ntKeep) {
			this.#ntOff = true;
			try { blocks = this.#parseDocument(documentXml, rels, numFormats, rules, comments); } finally { this.#ntOff = false; }
		}

		// literal check only here (no normaliser at extract time) — the
		// full detection chain runs in TrimFrontMatter, which gets one
		const hasContentStart = blocks.some((b) => this.IsContentStart(b, null, rules));

		// the module-specific front-matter fields (Subject/Course/Module
		// Code/Key Contact/Date submitted) — Course backs up an English
		// title later (front_matter_metadata data rule)
		const metadata = this.#extractMetadata(blocks, rules);

		return { blocks, rels, mtkFlag, hasContentStart, metadata, pictures: pictures ? pictures.byName : null };
	};

	/**
	 * The document XML with every tracked-change PREVIOUS-properties element (Input_Doc_Rules.tracked_format_changes.elements —
	 * w:rPrChange, w:pPrChange …) removed with everything inside it. Each such element holds the properties as they were
	 * before the tracked change and never nests inside another of its own name, so one lazy match per element is exact.
	 * Unchanged when the rule is off or names nothing.
	 */
	/**
	 * THE STRUCK WORDS THE WRITER RETYPED (Input_Doc_Rules.struck_correction; env STRUCKFIX_OFF). The writer struck a word through
	 * in Word and typed its correction straight after it («~~Hangai ate~~ Hangaia te tau tahi …»): the struck run is the old
	 * wording, so it is dropped. Only a struck run of plain words whose first word (min_letters or more) the next unstruck words
	 * open with again; struck words with no retyped word after them are left as they are (a published page may keep them).
	 */
	static #dropStruckCorrection(xml, rules) {
		const sc = rules?.struck_correction;
		if (!sc || sc.enabled === false || typeof xml !== "string" || xml.indexOf("<w:strike") < 0) return xml;
		if (typeof process !== "undefined" && process.env && process.env[sc.env || "STRUCKFIX_OFF"]) return xml;
		const minL = sc.min_letters ?? 4;
		const chg = /<w:rPrChange\b[^>]*?(?:\/>|>[\s\S]*?<\/w:rPrChange>)/g;
		const struck = (r) => /<w:strike(?:\s*\/>|\s+w:val="(?:1|true|on)")/.test(r.replace(chg, ""));
		return xml.replace(/<w:p\b[\s\S]*?<\/w:p>/g, (p) => {
			if (p.indexOf("<w:strike") < 0) return p;
			const runs = [];
			for (const m of p.matchAll(/<w:r\b[\s\S]*?<\/w:r>/g)) {
				const text = [...m[0].matchAll(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>/g)].map((t) => t[1]).join("");
				if (!text) continue;
				runs.push({ at: m.index, xml: m[0], text, struck: struck(m[0]) });
			}
			const drop = [];
			for (let i = 0; i < runs.length; i++) {
				if (!runs[i].struck) continue;
				let j = i;
				while (j + 1 < runs.length && runs[j + 1].struck) j++;
				const old = runs.slice(i, j + 1).map((r) => r.text).join("").trim();
				const next = runs.slice(j + 1, j + 5).filter((r) => !r.struck).map((r) => r.text).join("").trimStart();   // the words after it, across runs
				const w0 = old.split(/\s+/)[0] ?? "", n0 = next.split(/\s+/)[0] ?? "";
				if (/^[\p{L}\s'’-]+$/u.test(old) && w0.length >= minL && n0.length > w0.length
					&& n0.toLowerCase().startsWith(w0.toLowerCase())) drop.push(...runs.slice(i, j + 1));
				i = j;
			}
			if (!drop.length) return p;
			let out = p;
			for (const r of drop.reverse()) out = out.slice(0, r.at) + out.slice(r.at + r.xml.length);
			return out;
		});
	}

	/**
	 * A RED OPENER TYPED WITHOUT ITS BRACKETS. ENWJ206 lesson 2 types, in red, «Hint Button:» (no square brackets), the tip in
	 * black, then «[end hint button]». The bracketed closer shows the red words are the opener of the same widget, so the run
	 * reads «[Hint Button]». Only a run whose whole text is one of the listed opener words, in a paragraph that holds the
	 * listed closer. Data Input_Doc_Rules.bare_opener; env BAREOPENER_OFF.
	 */
	static #bracketBareOpener(xml, rules) {
		const bo = rules?.bare_opener;
		if (!bo || bo.enabled === false || typeof xml !== "string") return xml;
		if (typeof process !== "undefined" && process.env && process.env[bo.env || "BAREOPENER_OFF"]) return xml;
		const pairs = bo.pairs ?? [];
		if (!pairs.length) return xml;
		return xml.replace(/<w:p\b[\s\S]*?<\/w:p>/g, (p) => {
			const plain = [...p.matchAll(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>/g)].map((t) => t[1]).join("");
			for (const pr of pairs) {
				if (!new RegExp(pr.closer, "i").test(plain)) continue;
				const openRe = new RegExp(pr.opener, "i");
				let done = false;
				const out = p.replace(/<w:r\b[\s\S]*?<\/w:r>/g, (r) => {
					if (done) return r;
					const ts = [...r.matchAll(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>/g)];
					if (ts.length !== 1 || !openRe.test(ts[0][1])) return r;
					done = true;
					return r.replace(ts[0][0], `<w:t xml:space="preserve">[${pr.tag}] </w:t>`);
				});
				if (done) return out;
			}
			return p;
		});
	}

	static #dropTrackedFormatting(xml, rules) {
		const tf = rules?.tracked_format_changes;
		if (!tf || tf.enabled === false || !(tf.elements ?? []).length) return xml;
		if (typeof process !== "undefined" && process.env && process.env[tf.env || "TRACKEDFMT_OFF"]) return xml;
		const names = tf.elements.map((n) => String(n).replace(/[^A-Za-z]/g, "")).filter(Boolean).join("|");
		if (!names) return xml;
		let out = String(xml ?? "");
		// A WORD CUT OUT OF A RED PHRASE BY THE CHANGE stays red (tracked_format_changes.red_phrase_slip): a run whose change
		// took the red off, with red words before it that close no tag and no black text after it before the next red run or
		// the paragraph's end («[button] Check your » red, «answers» black, «[button] Reset» red), is a slip inside the
		// writer's instruction — its previous properties are kept (the element renamed, so the removal below passes it by).
		const sl = tf.red_phrase_slip;
		if (sl && sl.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[sl.env || "TRACKEDREDSLIP_OFF"])) {
			const redHex = rules?.red_runs?.red_hex_values ?? [];
			const isRed = (r) => redHex.includes(r.match(/<w:color w:val="([0-9A-Fa-f]{6})"/)?.[1]?.toLowerCase());
			const chg = /<w:rPrChange\b[^>]*?(?:\/>|>[\s\S]*?<\/w:rPrChange>)/g;
			const keepName = sl.kept_element ?? "rPrChangeKept";
			out = out.replace(/<w:p\b[\s\S]*?<\/w:p>/g, (p) => {
				if (p.indexOf("<w:rPrChange") < 0) return p;
				const runs = [];
				for (const m of p.matchAll(/<w:r\b[\s\S]*?<\/w:r>/g)) {
					const text = [...m[0].matchAll(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>/g)].map((t) => t[1]).join("");
					if (!text.trim()) continue;
					const cur = m[0].replace(chg, "");
					runs.push({ at: m.index, xml: m[0], text, red: isRed(cur), wasRed: !isRed(cur) && isRed(m[0]) && m[0] !== cur });
				}
				const keep = [];
				runs.forEach((r, i) => {
					if (!r.wasRed || i === 0) return;
					const before = runs[i - 1];
					if (!before.red || /\]\s*$/.test(before.text)) return;
					const after = runs[i + 1];
					if (after && !after.red) return;
					keep.push(r);
				});
				if (!keep.length) return p;
				let s = p;
				for (const r of keep.reverse()) {
					const kept = r.xml.replace(/<w:rPrChange\b/g, `<w:${keepName}`).replace(/<\/w:rPrChange>/g, `</w:${keepName}>`);
					s = s.slice(0, r.at) + kept + s.slice(r.at + r.xml.length);
				}
				return s;
			});
		}
		return out.replace(new RegExp(`<w:(${names})\\b[^>]*?(?:\\/>|>[\\s\\S]*?<\\/w:\\1>)`, "g"), "");
	}

	/**
	 * Is this block the content-start boundary?
	 * Detection chain per Input_Doc_Rules.content_start:
	 *  (1) LITERAL fragment ("title bar") — the standard template opener;
	 *  (2) CANONICAL resolution — Fundamentals templates open with
	 *      [Fundamental content]/[Fundamental 1 code] (canonical "lesson
	 *      content") or a bare [Title] instead (as in ARFUN01, MXFUN03,
	 *      EXPFUN04). Needs the normaliser, hence the parameter.
	 *
	 * @param {Object} block - a paraBlock
	 * @param {TagNormaliser|null} normaliser - for the canonical chain
	 * @param {Object} rules - Input_Doc_Rules.json (defaults to loaded)
	 * @returns {boolean}
	 */
	static IsContentStart(block, normaliser = null, rules = DataService.Data.InputDocRules) {
		if (block.kind !== "para") return false;
		const folded = Utils.Fold(block.text);

		// (1) the literal fragment — fast path, no normaliser needed
		if (rules.content_start.content_start_fragments.some((frag) =>
			new RegExp(`\\[\\s*${Utils.RegexEscape(frag)}\\s*\\]`).test(folded))) {
			return true;
		}

		// (2) canonical resolution of the block's RED spans only — black
		// text in front-matter tables ("Resource title" …) must never match
		if (!normaliser) return false;
		const canonicals = rules.content_start.content_start_canonicals ?? [];
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		for (const m of block.text.matchAll(RED)) {
			const primary = normaliser.Parse(m[1]).primary;
			if (primary && canonicals.includes(primary.tag)) return true;
		}
		return false;
	};

	/**
	 * Captures the FILLED module-specific front-matter fields from the gray
	 * info table ('Label: value' paragraphs), per front_matter_metadata.
	 * A bare 'Label:' (blank template row) is skipped.
	 *
	 * @param {Object[]} blocks
	 * @param {Object} rules - Input_Doc_Rules.json
	 * @returns {Object} { subject, course, moduleCode, keyContact, dateSubmitted } (only filled keys)
	 */
	static #extractMetadata(blocks, rules) {
		const cfg = rules.front_matter_metadata;
		if (!cfg) return {};
		const out = {};
		// labels checked longest-first so "key contact (name, email…)" wins
		// over a bare "key contact"
		const fieldByLabel = [];
		for (const [field, def] of Object.entries(cfg.fields)) {
			for (const label of def.labels) fieldByLabel.push([Utils.Fold(label), field]);
		}
		fieldByLabel.sort((a, b) => b[0].length - a[0].length);

		for (const b of blocks) {
			if (b.kind !== "para") continue;
			// the raw paragraph text without red markers / markdown
			const text = b.text.replace(/\u{1f534}/gu, "").replace(/\[\/?RED TEXT\]/g, "")
				.replace(/\*\*/g, "").trim();
			const colon = text.indexOf(":");
			if (colon < 0) continue;
			const labelFolded = Utils.Fold(text.slice(0, colon));
			const value = text.slice(colon + 1).trim();
			if (!value) continue;   // blank template row
			const hit = fieldByLabel.find(([l]) => labelFolded === l);
			if (hit && !out[hit[1]]) out[hit[1]] = value;
		}

		// TABLE-ROW metadata (the PNR family's MTK "Te Aka Taumatua"
		// template): its front matter carries the module info as a TABLE
		// ("Module Name | Ngā tau: 1 | Numbers: 1"), not "Label: value"
		// paragraphs, so the paragraph walk above never captured it. Only the
		// fields listed in table_row_fields are read from table rows —
		// deliberately NOT course/moduleCode, so the "Course is the title
		// backup" path never fires from a table row. The captured moduleName
		// is the bilingual title source when
		// the module has no [TITLE BAR] payload (see PageAssembler).
		// Env toggle: REODROPMENU_OFF.
		const tableFields = new Set(cfg.table_row_fields ?? []);
		if (tableFields.size
			&& !(typeof process !== "undefined" && process.env && process.env.REODROPMENU_OFF)) {
			const clean = (s) => String(s ?? "")
				.replace(/\u{1f534}/gu, "").replace(/\[\/?RED TEXT\]/g, "")
				.replace(/\*\*/g, "").trim();
			for (const b of blocks) {
				if (b.kind !== "table") continue;
				for (const row of (b.rows ?? [])) {
					if (!Array.isArray(row) || row.length < 2) continue;
					const labelFolded = Utils.Fold(clean(row[0]));
					const hit = fieldByLabel.find(([l, f]) => labelFolded === l && tableFields.has(f));
					if (!hit) continue;
					const value = clean(row[1]);
					if (value && !out[hit[1]]) out[hit[1]] = value;
				}
			}
		}
		// The MTK title source: the TRR1xx table has NO Module Name row — the
		// Module Code cell carries the title after the code ("TRR108: Ngā Orokati Tuarua –
		// Final Consonants"). Keep that remainder as metadata.moduleCodeTitle for the
		// PageAssembler fallback. Data front_matter_metadata.title_in_code_cell; env MTKTITLES_OFF.
		const tic = cfg.title_in_code_cell;
		if (tic && tic.enabled !== false && Array.isArray(tic.labels)
			&& !(typeof process !== "undefined" && process.env && process.env.MTKTITLES_OFF)) {
			const clean2 = (s) => String(s ?? "").replace(/\u{1f534}/gu, "").replace(/\[\/?RED TEXT\]/g, "").replace(/\*\*/g, "").trim();
			const want = new Set(tic.labels.map((l) => Utils.Fold(l)));
			for (const b of blocks) {
				if (b.kind !== "table" || out[tic.field ?? "moduleCodeTitle"]) continue;
				for (const row of (b.rows ?? [])) {
					if (!Array.isArray(row) || row.length < 2 || !want.has(Utils.Fold(clean2(row[0])))) continue;
					const noSplit = !(typeof process !== "undefined" && process.env && process.env.MTKCELLTITLE_OFF);
					const m = (noSplit ? /^\s*[A-Za-z]{2,8}\d{2,5}(?!\d)[A-Za-z]?\s*[:\u2013\u2014\-]?\s*(.+)$/ : /^\s*[A-Za-z]{2,8}\d{2,5}[A-Za-z]?\s*[:\u2013\u2014\-]?\s*(.+)$/).exec(clean2(row[1]));
					if (m && m[1].trim()) { out[tic.field ?? "moduleCodeTitle"] = m[1].trim(); break; }
				}
			}
		}
		return out;
	};

	/**
	 * PAGE-BOUNDARY MARKERS TYPED AS TABLE ROWS ARE PARAGRAPHS (PMT101, the
	 * MTK "Te Aka Taumatua" template written as ONE table).
	 *
	 * WHY: PNR107 and the other MTK bilingual modules carry [MODULE CONTENT:
	 * PAGE 1] / [END OF PAGE] / [LESSON N CONTENT] / [END OF DROP DOWN MENU]
	 * as paragraphs BETWEEN one English ║ Māori table per page. PMT101's
	 * writer kept the whole module in one table and typed those markers as
	 * rows (the red span alone in the left cell, the right cell empty), so
	 * IsContentStart — paragraphs only — would never see a content start and
	 * the module would be refused as "no Writers Template". Splitting the table
	 * at each such row and emitting the marker as a paraBlock turns PMT101's
	 * block stream into exactly PNR107's shape; recognition, the trim, the
	 * drop-down rescue, the page splitter and the bilingual handlers then run
	 * unchanged.
	 *
	 * SCOPE: a row qualifies only when EVERY non-empty cell is exactly one red
	 * span resolving to a promote_tags canonical and nothing else (PMT101's
	 * shape). The [TITLE BAR] ║ [TITLE BAR] rows of the MTK modules are content
	 * rows and "title bar" is not a promote tag; a marker beside other cell text
	 * (ENGS202's page-opener table) never qualifies. Every untouched document
	 * gets the SAME array back — a no-op by construction.
	 *
	 * Data: Input_Doc_Rules.content_start.table_row_boundary_markers.
	 * Env: ROWMARKER_OFF.
	 *
	 * @param {Object[]} blocks - extracted blocks (tables carry .rows / .rowLinks)
	 * @param {TagNormaliser|null} normaliser - resolves the cell spans (required)
	 * @param {ConversionRun|null} run - note surfacing
	 * @returns {Object[]} the same array when nothing qualifies, else a new list
	 */
	static PromoteTableRowMarkers(blocks, normaliser, run = null) {
		const cfg = DataService?.Data?.InputDocRules?.content_start?.table_row_boundary_markers;
		if (!normaliser || !cfg || cfg.enabled === false || !Array.isArray(blocks)) return blocks;
		const envKey = cfg.env || "ROWMARKER_OFF";
		if (typeof process !== "undefined" && process.env && process.env[envKey]) return blocks;
		const tags = new Set(cfg.promote_tags ?? []);
		if (!tags.size || !blocks.some((b) => b && b.kind === "table")) return blocks;
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		const tm = DataService.Data.InputDocRules.table_markers;
		// the marker text of a qualifying row, else null
		const markerOf = (cells) => {
			let text = null;
			for (const c of cells) {
				const s = String(c ?? "").trim();
				if (!s) continue;
				const spans = [...s.matchAll(RED)];
				if (spans.length !== 1 || s.replace(RED, "").replace(/[\s*_]/g, "")) return null;
				const primary = normaliser.Parse(spans[0][1]).primary;
				if (!primary || !tags.has(primary.tag)) return null;
				text = text ?? s;
			}
			return text;
		};
		// a slice of the table between two markers; null when every row in the
		// slice is blank (the writer's spacer rows around a marker are not
		// content — emitted as a table they would stand between an [END OF
		// PAGE] and the next [LESSON N CONTENT] and trip the splitter's AR-5)
		const subTable = (src, from, to) => {
			const rows = src.rows.slice(from, to);
			if (!rows.some((cells) => (cells ?? []).some((c) => String(c ?? "").trim()))) return null;
			const rowLinks = (src.rowLinks ?? []).slice(from, to);
			const blk = {
				kind: "table", rows, rowLinks, links: rowLinks.flat(), wtPage: src.wtPage,
				text: [tm.open, ...rows.map((cells) => `${tm.row_prefix}${cells.join(tm.column_separator)}`), tm.close].join("\n"),
			};
			if (src.cellMarks) blk.cellMarks = src.cellMarks.slice(from, to);
			if (src.cellSpans) blk.cellSpans = src.cellSpans.slice(from, to);
			if (src.cellParas) blk.cellParas = src.cellParas.slice(from, to);
			return blk;
		};
		let promoted = 0;
		const out = [];
		for (const b of blocks) {
			if (!b || b.kind !== "table" || !Array.isArray(b.rows)) { out.push(b); continue; }
			const cuts = [];
			b.rows.forEach((cells, i) => {
				const text = Array.isArray(cells) ? markerOf(cells) : null;
				if (text) cuts.push([i, text]);
			});
			if (!cuts.length) { out.push(b); continue; }
			let from = 0;
			const push = (blk) => { if (blk) out.push(blk); };
			for (const [i, text] of cuts) {
				if (i > from) push(subTable(b, from, i));
				out.push({ kind: "para", text, links: [], wtPage: b.wtPage, list: "", listLevel: 0 });
				from = i + 1;
				promoted++;
			}
			if (from < b.rows.length) push(subTable(b, from, b.rows.length));
		}
		if (!promoted) return blocks;
		run?.AddNote("info", "DocxExtractor",
			`${promoted} page-boundary marker(s) typed as table rows promoted to paragraphs — the one-table MTK template (env ${envKey} reverts).`);
		return out;
	};

	/**
	 * IS THIS DOCUMENT THE ACTIVITY-TABLE DIALECT?
	 * The XOTP reader family carries no red tags at all: its structure is one
	 * two-column table whose header row reads "Section heading | Text/Activity"
	 * (the table opens with a merged title row, so the header may be the second
	 * row — `scan_rows`). True when any table's first `scan_rows` rows hold a
	 * row whose first two non-empty cells fold to that header pair (the XOTP
	 * Writers Templates). Same test as the parsed-text tab's
	 * OutputFormatter.ACTIVITY_TABLE_NOTICE. Data: Input_Doc_Rules.input_shapes.activity_table.
	 * Env: ACTTABLE_OFF.
	 *
	 * @param {Object[]} blocks
	 * @param {Object} rules - Input_Doc_Rules.json (defaults to loaded)
	 * @returns {boolean}
	 */
	static IsActivityTableDoc(blocks, rules = DataService.Data.InputDocRules) {
		const cfg = rules?.input_shapes?.activity_table;
		if (!cfg || cfg.enabled === false || !Array.isArray(blocks)) return false;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "ACTTABLE_OFF"]) return false;
		const want = (cfg.header ?? []).map((h) => Utils.Fold(h).replace(/[*_]/g, "").replace(/\s+/g, " ").trim());
		if (want.length < 2) return false;
		const scan = Math.max(1, cfg.scan_rows ?? 3);
		const fold = (c) => Utils.Fold(String(c ?? "")).replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
		return blocks.some((b) => b && b.kind === "table" && Array.isArray(b.rows)
			&& b.rows.slice(0, scan).some((row) => {
				const cells = (Array.isArray(row) ? row : []).map(fold).filter((c) => c.length);
				return cells.length >= 2 && cells[0] === want[0] && cells[1] === want[1];
			}));
	};

	/**
	 * THE ACTIVITY-TABLE ADAPTER: turns the XOTP
	 * reader family's "Section heading | Text/Activity" table into the
	 * synthetic red-tag paragraph stream the whole existing pipeline already
	 * speaks, so no builder, menu shell or page-splitter rule is new. The
	 * mapping is DATA (Input_Doc_Rules.input_shapes.activity_table.adapter):
	 *   - the title row → [TITLE BAR] + the title;
	 *   - the Overview row → each lesson page's [Lesson Overview] block (the
	 *     writer's "(dropdown at top right)" IS the lesson-page module menu;
	 *     the gold has no overview page);
	 *   - Introduction → [H2] + [Body]; Online book → [Carousel] (+ the story
	 *     questions when the writer put them in the same row); Questions →
	 *     [alert] [H3] + the numbered lines (an <ol>);
	 *   - a numbered row → [Activity N] (lettered) / a bare [Activity] (the
	 *     positional letter), the section heading as [H2] when the row
	 *     also carries its own title, [H3], the instruction line, the widget
	 *     invocation the section's words name (widget_hints — the heading
	 *     decides, a CS: line only confirms), then the payload;
	 *   - Share with your kaiako → [Activity] [H3] + the two [button]s (the
	 *     dropbox post-pass adds the class token);
	 *   - Quiz + the nested "I can" table → nothing (the D2L self-assessment
	 *     quiz, spec §3.2), recorded in a note;
	 *   - the page break: lettered labels break where the lesson digit
	 *     changes, bare numbers after the data-declared row (spec §3.3).
	 * A wholly parenthetical line is the writer's instruction to the
	 * developer — emitted as a red bracket-less span (an instruction to the
	 * normaliser, a Writers Note on the page); a CS: line stays a plain
	 * paragraph for the addressee-prefix scheme. The reader book
	 * (carousel images, matching sentences, credits) is in none of the
	 * documents: those widgets ship as the standard hand-off placeholders.
	 * Called from ModuleResolver.PrepareRun for a document IsActivityTableDoc
	 * accepted; every other document never reaches it. Env: ACTTABLEADAPT_OFF.
	 *
	 * @param {Object[]} blocks - the extracted blocks (one table carries the module)
	 * @param {TagNormaliser|null} normaliser - unused (the stream is literal)
	 * @param {ConversionRun|null} run - note surfacing
	 * @returns {Object[]} the adapted block list (the same array when nothing applies)
	 */
	static AdaptActivityTable(blocks, normaliser, run = null) {
		const rules = DataService?.Data?.InputDocRules;
		const cfg = rules?.input_shapes?.activity_table;
		const ad = cfg?.adapter;
		if (!cfg || !ad || ad.enabled !== true || !Array.isArray(blocks)) return blocks;
		if (typeof process !== "undefined" && process.env && process.env[ad.env || "ACTTABLEADAPT_OFF"]) return blocks;
		const ti = blocks.findIndex((b) => b && b.kind === "table" && this.IsActivityTableDoc([b], rules));
		if (ti < 0) return blocks;
		const tbl = blocks[ti];
		const brk = rules.table_markers?.in_cell_line_break ?? " / ";
		const RED = (s) => `\u{1f534}[RED TEXT] ${s} [/RED TEXT]\u{1f534}`;
		const TAG = (t) => RED(`[${t}]`);
		const fold = (s) => Utils.Fold(String(s ?? "")).replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
		const plain = (s) => String(s ?? "").replace(/\*\*|__/g, "").replace(/\s+/g, " ").trim();
		const lines = (cell) => String(cell ?? "").split(brk).map((s) => s.trim()).filter(Boolean);
		const re = (p, f = "i") => new RegExp(p, f);
		const sep = ad.heading_pair_separator ?? " | ";
		const titleReject = re(ad.title_line_reject ?? "^(cs:|to cs:|instruction|\\()");
		const titleMaxW = ad.title_line_max_words ?? 6;
		const stripPrefixes = (ad.strip_line_prefixes ?? ["instruction:"]).map((p) => fold(p));
		const paren = (s) => /^\(.*\)$/.test(plain(s));
		const isCs = (s) => re(ad.cs_line_pattern ?? "^(to\\s+)?cs\\s*:").test(plain(s));
		const isImage = (s) => /^\[IMAGE:/i.test(String(s).trim());
		const instructionLine = (s) => stripPrefixes.some((p) => fold(s).startsWith(p));
		const stripInstruction = (s) => {
			const f = fold(s); const p = stripPrefixes.find((x) => f.startsWith(x));
			if (!p) return s;
			return String(s).replace(re("^\\s*(\\*\\*)?" + p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*(\\*\\*)?\\s*"), "").trim();
		};
		const isTitleLine = (s, maxW = titleMaxW) => {
			const t = plain(s);
			if (!t || titleReject.test(fold(t)) || isImage(t)) return false;
			if (/[.:;]$/.test(t)) return false;
			return t.split(/\s+/).length <= maxW;
		};
		const leftInstr = re(ad.instruction_line_pattern ?? "^(insert|create|reproduce|please)\\b");
		// ---- the rows ---------------------------------------------------------
		const rows = tbl.rows ?? [];
		const want = (cfg.header ?? []).map((h) => fold(h));
		const hdr = rows.findIndex((r) => { const c = (r ?? []).map(fold).filter(Boolean); return c.length >= 2 && c[0] === want[0] && c[1] === want[1]; });
		if (hdr < 0) return blocks;
		let title = "";
		for (let r = 0; r < hdr && !title; r++) {
			const t = plain((rows[r] ?? []).filter((c) => String(c ?? "").trim()).join(" "));
			for (const p of (ad.title_patterns ?? [])) { const m = re(p).exec(t); if (m && m[2]) { title = m[2].trim(); break; } }
			if (!title && t) title = t;
		}
		const out = [];
		const push = (text, links) => out.push({ kind: "para", text, links: (links ?? []).slice(), wtPage: tbl.wtPage, list: "", listLevel: 0 });
		push(TAG("TITLE BAR") + (title ? `**${title}**` : ""), tbl.links);
		let overview = [], overviewLinks = [];
		let lessonNo = 0, bareCount = 0, skipped = 0, activities = 0, pageOpen = false;
		const breakAfter = ad.page_break?.bare_numbers_break_after ?? 3;
		// the success criteria typed only in the nested «I can | Yes | No | Sometimes» table under the Quiz row: its
		// statements, for the overview's «I can:» list (data quiz_i_can_to_overview; env QUIZICAN_OFF)
		const qc = ad.quiz_i_can_to_overview;
		const iCan = [];
		if (qc && qc.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[qc.env || "QUIZICAN_OFF"])) {
			const hRe = re(qc.header_match ?? "^i can$"), yRe = re(qc.yes_match ?? "^yes$");
			const q = rows.findIndex((row, i) => i > hdr && (row ?? []).some((c, k) =>
				hRe.test(fold(lines(c).pop() ?? "")) && yRe.test(fold((row ?? [])[k + 1] ?? ""))));
			if (q > hdr) for (let i = q + 1; i < rows.length; i++) {
				const row = (rows[i] ?? []).map((c) => plain(c));
				if (!row.some(Boolean)) continue;
				if (!row[0] || row.slice(1).some(Boolean)) break;   // a statement row carries words in its first cell alone
				iCan.push(row[0]);
			}
		}
		const openLesson = (n, links) => {
			if (pageOpen) push(TAG("End page"), []);
			lessonNo = n; pageOpen = true;
			push(TAG(`LESSON ${n}`), []);
			if (overview.length) {
				push(TAG(ad.lesson_overview_tag ?? "Lesson Overview"), overviewLinks);
				for (const l of overview) push(l, overviewLinks);
			}
		};
		const ensurePage = (links) => { if (!pageOpen) openLesson(1, links); };
		const emitBody = (ls, links, first = true) => {
			for (const l of ls) {
				if (fold(l) === "instruction:" || fold(l) === "instruction") continue;
				if (paren(l) && ad.parenthetical_as_instruction !== false) { push(RED(plain(l)), links); continue; }
				const s = stripInstruction(l);
				if (!s) continue;
				// a `CS:` / `To CS:` line is the writer's note to Creative Services — a RED span, so the
				// standard instruction path renders it as the Writers Note (data cs_lines_as_instruction)
				if (isCs(s) && ad.cs_lines_as_instruction !== false) { push(RED(plain(s)), links); continue; }
				if (first && !isImage(s) && !isCs(s)) { push(TAG("Body") + s, links); first = false; }
				else push(s, links);
			}
			return first;
		};
		const emitQuestions = (ls, links) => {
			const qs = ls.filter((l) => !/^instruction:?$/.test(fold(l)));
			let t = ad.questions_title_default ?? "Story questions";
			if (qs.length && isTitleLine(qs[0], ad.questions_title_max_words ?? 4)) t = plain(qs.shift());
			// the title rides the alert tag as its embedded lead (the callout's own lead element — the family's
			// alert variant fixes it at h3) unless questions_title_as_lead is false; the extractor marks every
			// cell list "• " (a cell carries no numFmt), so questions_list "numbered" restores the writer's
			// decimal list (verified in the docx: numId → decimal) and renderBlackText builds the <ol>
			const asLead = ad.questions_title_as_lead !== false;
			push(asLead ? RED(`[${ad.alert_tag ?? "alert"}] ${t}`) : TAG(ad.alert_tag ?? "alert"), links);   // the lead INSIDE the span
			if (!asLead) push(TAG("H3") + t, links);
			const numbered = ad.questions_list === "numbered";
			emitBody(numbered ? qs.map((l) => String(l).replace(/^\s*\u2022\s+/, "1. ")) : qs, links);
			push(TAG("End alert"), links);
		};
		const hintFor = (text) => {
			const f = fold(text);
			for (const h of (ad.widget_hints ?? [])) if (re(h.match).test(f)) return h.tag;
			return null;
		};
		for (let r = hdr + 1; r < rows.length; r++) {
			const cells = (rows[r] ?? []).map((c) => String(c ?? ""));
			const nonEmpty = cells.filter((c) => c.trim());
			if (!nonEmpty.length) continue;
			const links = tbl.rowLinks?.[r] ?? [];
			const left = cells.length >= 2 ? cells[0] : "";
			const right = cells.length >= 2 ? cells.slice(1).join(brk) : cells[0];
			const leftLines = lines(left).filter((l) => !paren(l));
			const leftFold = leftLines.map(fold).join(" / ");
			let sec = null;
			for (const s of (ad.sections ?? [])) { if (re(s.match).test(leftFold)) { sec = s; break; } }
			const role = sec?.role ?? null;
			if (role === "skip") {
				skipped++;
				if (sec.terminal) { skipped += rows.length - r - 1; break; }   // the nested "I can" rows follow the Quiz row
				continue;
			}
			const rightLines = lines(right);
			if (role === "overview") {
				overview = rightLines.slice(); overviewLinks = links;
				// An Overview line that is ONLY a link label to a Google Doc becomes a red
				// To Do carrying the link — data overview_link_only_todo (env XOTPOVERVIEW_OFF)
				const olt = ad.overview_link_only_todo;
				if (olt && olt.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[olt.env || "XOTPOVERVIEW_OFF"])) {
					const urlRe = re(olt.url_match ?? "docs\\.google\\.com/document");
					overview = overview.map((l) => {
						const t = plain(l).trim();
						const lk = t && (links ?? []).find((k) => k && plain(String(k.text ?? "")).trim() === t && urlRe.test(String(k.target ?? "")));
						return lk ? RED(String(olt.note ?? "").replace("{url}", String(lk.target))) : l;
					});
				}
				// the row's own left-cell label ("Overview") leads the menu as a bold label (the gold's first
				// `<h3><span>Overview</span></h3>`) — data overview_label_from_cell
				const lab = ad.overview_label_from_cell !== false ? plain(leftLines[0] ?? "") : "";
				if (lab && !/^\*\*/.test(String(overview[0] ?? "").trim())) overview.unshift(`**${lab}**`);
				// an Overview cell with no «I can» list of its own takes the Quiz row's statements as its success criteria
				if (iCan.length && !overview.some((l) => /^i can\b/.test(fold(plain(l))))) overview.push(qc.label ?? "I can:", ...iCan);
				// the success-criteria items after an "I can:" label are typed as PLAIN paragraphs in the
				// cell (no numPr) — the gold lists them (<ul><li>; KB 01B / constraint 23),
				// so they take the corpus bullet prefix up to the next bold label or the first long prose
				// line, and renderBlackText groups them into one <ul> — data overview_list_after_label
				const ol = ad.overview_list_after_label;
				if (ol && ol.enabled !== false) {
					const labRe = re(ol.label_match ?? "^i can\\s*:?$");
					const stopW = ol.stop_min_words ?? 16;
					const bp = rules.formatting_markers?.bullet_prefix ?? "• ";
					let listing = false;
					overview = overview.map((l) => {
						const t = String(l ?? "").trim();
						if (labRe.test(fold(t))) { listing = true; return l; }
						if (!listing) return l;
						if (/^\*\*/.test(t) || paren(t) || isCs(t) || plain(t).split(/\s+/).length >= stopW || /^\s*•\s/.test(t)) { listing = false; return l; }
						return `${bp}${t}`;
					});
				}
				continue;
			}
			ensurePage(links);
			if (role === "introduction") {
				push(TAG("H2") + leftLines.map(plain).join(sep), links);
				emitBody(rightLines, links);
				continue;
			}
			if (role === "online_book") {
				const splitRe = re(ad.online_book_questions_split ?? "^instruction");
				const k = rightLines.findIndex((l) => splitRe.test(fold(l)));
				const before = k < 0 ? rightLines : rightLines.slice(0, k);
				const after = k < 0 ? [] : rightLines.slice(k);
				push(TAG("Carousel"), links);
				for (const l of before) push(paren(l) ? RED(plain(l)) : l, links);
				if (after.length) emitQuestions(after, links);
				continue;
			}
			if (role === "questions") { emitQuestions(rightLines, links); continue; }
			if (role === "share") {
				push(TAG("Activity"), links);
				push(TAG("H3") + leftLines.map(plain).join(sep), links);
				const btnRe = re(ad.button_line_pattern ?? "\\bbutton\\b");
				const body = [], buttons = [];
				for (const l of rightLines) {
					const t = String(l).replace(/\*\*|__|\*/g, "").trim();
					if (btnRe.test(t)) {
						// "Upload to dropbox button   Go to assessment quiz button" → one [button] per label
						for (const part of t.split(re(ad.button_split ?? "\\bbutton\\b", "i"))) {
							const lab = part.replace(/\s+/g, " ").trim();
							if (lab) buttons.push(lab);
						}
					} else body.push(l);
				}
				emitBody(body, links);
				for (const b of buttons) push(TAG("button") + " " + b, links);
				continue;
			}
			// ---- an activity row (numbered, or a section heading with no role) ----
			const labelLine = leftLines.find((l) => /^\d+[a-z]?$/i.test(plain(l)));
			let label = labelLine ? plain(labelLine).toUpperCase() : null;
			if (!label) { const m = /^(\d+[a-z]?)\b/i.exec(plain(leftLines[0] ?? "")); if (m) label = m[1].toUpperCase(); }
			const headingLines = leftLines.filter((l) => l !== labelLine && !/^\d+[a-z]?\b\s*$/i.test(plain(l)) && !leftInstr.test(fold(l)));
			const leftInstrLines = leftLines.filter((l) => leftInstr.test(fold(l)));
			const leftHeading = headingLines.map((l) => plain(l).replace(/^\d+[a-z]?\s+/i, "")).filter(Boolean).join(sep);
			const lettered = !!label && /[a-z]$/i.test(label);
			if (lettered) {
				const digit = parseInt(label, 10);
				if (digit > lessonNo) openLesson(digit, links);
			} else if (label) {
				bareCount++;
				if (bareCount === breakAfter + 1) openLesson(lessonNo + 1, links);
			}
			const rest = rightLines.slice();
			let rightTitle = null;
			if (rest.length && isTitleLine(rest[0])) rightTitle = plain(rest.shift());
			let h3 = null;
			if (leftHeading && rightTitle) { push(TAG("H2") + leftHeading, links); h3 = rightTitle; }
			else h3 = rightTitle || leftHeading || null;
			push(lettered ? TAG(`Activity ${label}`) : TAG("Activity"), links);
			activities++;
			if (h3) push(TAG("H3") + h3, links);
			for (const l of leftInstrLines) push(RED(plain(l)), links);
			const widget = hintFor(left + brk + right);
			const instr = rest.filter((l) => instructionLine(l));
			const payload = rest.filter((l) => !instructionLine(l));
			let first = emitBody(instr, links, true);
			if (widget) push(TAG(widget), links);
			emitBody(payload, links, first && !widget);
		}
		if (!pageOpen) {
			run?.AddNote("warn", "DocxExtractor", "Activity-table template: no body row recognised — the document was left as extracted.");
			return blocks;
		}
		push(TAG("End page"), []);
		run?.AddNote("info", "DocxExtractor",
			`Activity-table template adapted: ${activities} activity box(es) over ${lessonNo} page(s), the Overview row as each page's menu, `
			+ `${skipped} row(s) not emitted (the Quiz / 'I can' self-assessment rows are the D2L quiz, never a page); the reader book's images and matching `
			+ `sentences are not in the document — those widgets ship as hand-off boxes. Env ${ad.env || "ACTTABLEADAPT_OFF"} reverts.`);
		return [...blocks.slice(0, ti), ...out, ...blocks.slice(ti + 1)];
	};

	/**
	 * Is this document a Writers Template at all? True when any block is a
	 * recognised content start, OR the fallback applies (a red span
	 * resolving to a structural directive — bare-[H1] openers).
	 * Used by the upload classifier; TrimFrontMatter then finds the spot.
	 *
	 * @param {Object[]} blocks
	 * @param {TagNormaliser} normaliser
	 * @returns {boolean}
	 */
	static LooksLikeWritersTemplate(blocks, normaliser) {
		if (blocks.some((b) => this.IsContentStart(b, normaliser))) return true;
		const fallback = DataService.Data.InputDocRules.content_start
			.content_start_fallback_directives ?? [];
		if (!normaliser || !fallback.length) return false;
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		if (blocks.some((b) => b.kind === "para"
			&& [...b.text.matchAll(RED)].some((m) =>
				fallback.includes(normaliser.Parse(m[1]).primary?.directive)))) return true;
		// A Writers Template that types every tag inside bilingual table cells (TRR115) is recognised by its table-cell
		// [TITLE BAR] — the table-title-bar opener's own predicate — instead of being refused as 'no Writers Template'.
		// Data content_start.table_title_bar_opener.recognise_wt; env TABLETBWT_OFF.
		const ttbCfg = DataService.Data.InputDocRules.content_start?.table_title_bar_opener;
		const rwt = ttbCfg?.recognise_wt;
		if (!ttbCfg?.enabled || !rwt || rwt.enabled === false
			|| (typeof process !== "undefined" && process.env
				&& (process.env[rwt.env ?? "TABLETBWT_OFF"] || process.env[ttbCfg.env ?? "TABLETB_OFF"]))) return false;
		return blocks.some((b) => b.kind === "table"
			&& (b.rows ?? []).some((row) => row.some((cell) =>
				[...String(cell ?? "").matchAll(RED)].some((m) =>
					normaliser.Parse(m[1]).primary?.tag === "title bar"))));
	};

	/**
	 * Drops everything before the first content-start block.
	 *
	 * WHY: everything before the opener is generic template front-matter
	 * (submission checklist, LOT tags, Section A/B…) — out of scope by rule:
	 * not interpreted, not converted, not flagged.
	 *
	 * FALLBACK (chain step 3): when no opener exists at all, ALL blocks are
	 * returned and the caller must surface a loud warning — PageForge's own
	 * behaviour for these rare templates.
	 *
	 * @param {Object[]} blocks - all extracted blocks
	 * @param {TagNormaliser|null} normaliser - for the canonical chain
	 * @param {ConversionRun|null} run - surfacing
	 * @returns {Object[]} blocks from the boundary onward
	 */
	static TrimFrontMatter(blocks, normaliser = null, run = null) {
		let result = null;
		let start = blocks.findIndex((b) => this.IsContentStart(b, normaliser));

		// an instruction that only mentions the title does not open the document when the writer's own [TITLE BAR] follows
		// (content_start.later_title_bar; env LATERTITLEBAR_OFF)
		const ltb = DataService.Data.InputDocRules.content_start?.later_title_bar;
		if (start >= 0 && ltb && ltb.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[ltb.env ?? "LATERTITLEBAR_OFF"])) {
			const tb = new RegExp(ltb.title_bar_pattern, "i"), at = Utils.Fold(blocks[start].text);
			if (!tb.test(at) && new RegExp(ltb.instruction_pattern, "i").test(at)) {
				const later = blocks.findIndex((b, k) => k > start && b.kind === "para" && tb.test(Utils.Fold(b.text)));
				if (later >= 0) {
					run?.AddNote("info", "DocxExtractor", "Content opened at the writer's own [TITLE BAR]; an earlier instruction that mentions the title was not one.");
					if (run) run.titleBarNote = ltb.overview_note;   // the overview page says so (SkeletonBuilder)
					start = later;
				}
			}
		}

		// DROP-DOWN-MENU OPENER RESCUE (the MTK "Te Aka Taumatua"
		// bilingual template, the PNR101/102/104 family). That template has NO
		// paragraph-level [TITLE BAR] at all (its [TITLE BAR] tags live inside
		// TABLE cells, which the standard chain never sees), so the first
		// standard content-start found is the [LESSON 1 CONTENT] marker — and
		// everything before it (the "[Content for DROP DOWN MENU]" module-menu
		// section + the [MODULE CONTENT: PAGE 1] introduction) would be silently
		// trimmed away as front matter, leaving an EMPTY overview.
		// RESCUE: when the standard start is a LESSON-CONTENT start (NOT a
		// title-bar one) and a "[Content for DROP DOWN MENU]" paragraph exists
		// EARLIER, the document opens there instead. Scoping matters: a module
		// whose standard start IS a [TITLE BAR] paragraph (the TRR203/TRR301
		// shape — same marker family, but their title bar is already visible to
		// the standard chain) is left completely unchanged.
		// Data: content_start.content_start_fragments_dropdown.
		// Env toggle: REODROPMENU_OFF.
		if (start >= 0
			&& !(typeof process !== "undefined" && process.env && process.env.REODROPMENU_OFF)) {
			const rules = DataService.Data.InputDocRules;
			const ddFrags = rules.content_start.content_start_fragments_dropdown ?? [];
			if (ddFrags.length) {
				const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
				// is the found standard start a TITLE-BAR start? (literal fragment
				// or a red span resolving to the "title bar" canonical)
				const sb = blocks[start];
				const sbFolded = Utils.Fold(sb.text);
				let titleBarStart = /\[\s*title bar\s*\]/.test(sbFolded);
				if (!titleBarStart && normaliser) {
					titleBarStart = [...sb.text.matchAll(RED)].some((m) =>
						normaliser.Parse(m[1]).primary?.tag === "title bar");
				}
				if (!titleBarStart) {
					const dd = blocks.findIndex((b) => b.kind === "para"
						&& ddFrags.some((frag) =>
							new RegExp(`\\[\\s*${Utils.RegexEscape(frag)}\\s*\\]`).test(Utils.Fold(b.text))));
					if (dd >= 0 && dd < start) {
						run?.AddNote("info", "DocxExtractor",
							"Content opened at the [Content for DROP DOWN MENU] marker — the MTK drop-down-menu bilingual template (its overview lives before the first [LESSON N CONTENT]).");
						start = dd;
					}
				}
			}
		}

		// THE TABLE-CELL TITLE BAR OPENS THE DOCUMENT. The MTK bilingual template
		// (the TRR family) types its [TITLE BAR] inside a bilingual TABLE cell, which
		// the chain above never reads, so the document would open LATER — at [LESSON
		// 1 CONTENT], a later paragraph tag, or (no start at all) the fallback's first
		// paragraph tag — and the whole overview (and in TRR116 / TRR107 / TRR304 whole
		// lessons) would be trimmed as front matter. A table whose cell holds a red
		// span resolving to "title bar" BEFORE the start found here opens the document
		// instead. The drop-down template (PNR, TRR203 / 301) already opens before its
		// title-bar table, so it is untouched.
		// Data: content_start.table_title_bar_opener. Env toggle: TABLETB_OFF.
		const ttbCfg = DataService.Data.InputDocRules.content_start?.table_title_bar_opener;
		if (ttbCfg?.enabled && normaliser
			&& !(typeof process !== "undefined" && process.env && process.env[ttbCfg.env ?? "TABLETB_OFF"])) {
			const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
			const ttb = blocks.findIndex((b) => b.kind === "table"
				&& (b.rows ?? []).some((row) => row.some((cell) =>
					[...String(cell ?? "").matchAll(RED)].some((m) =>
						normaliser.Parse(m[1]).primary?.tag === "title bar"))));
			if (ttb >= 0 && (start < 0 || ttb < start)) {
				run?.AddNote("info", "DocxExtractor",
					"Content opened at the [TITLE BAR] typed inside a table cell (the MTK bilingual template) — the overview tables before the first paragraph-level start are content, not front matter.");
				start = ttb;
			}
		}
		// THE MODULE INTRODUCTION IS NEVER FRONT MATTER. With no literal [TITLE BAR], chain step 2 opens at the first red
		// span resolving to the "lesson content" canonical (the Fundamentals [Fundamental 1 code] opener); on ART1004 /
		// TWHK902 / SSFUN02 that span is a LESSON's [Lesson content] lying AFTER the template's own [MODULE INTRODUCTION],
		// so the whole overview and introduction would be trimmed as front matter. When the start is not a title-bar start
		// and a [MODULE INTRODUCTION] paragraph lies before it, the document opens at the first structural red span
		// (content_start_fallback_directives) when that span precedes the [MODULE INTRODUCTION], else at the [MODULE
		// INTRODUCTION]. Data content_start.module_intro_rescue; env MIRESCUE_OFF.
		const mirCfg = DataService.Data.InputDocRules.content_start?.module_intro_rescue;
		if (start >= 0 && normaliser && mirCfg && mirCfg.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[mirCfg.env ?? "MIRESCUE_OFF"])) {
			const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
			const prims = (b) => b?.kind === "para"
				? [...String(b.text || "").matchAll(RED)].map((m) => normaliser.Parse(m[1]).primary).filter(Boolean) : [];
			const sb = blocks[start];
			const titleBarStart = sb?.kind === "para" && (/\[\s*title bar\s*\]/.test(Utils.Fold(sb.text))
				|| prims(sb).some((p) => p.tag === "title bar"));
			if (!titleBarStart) {
				const mi = blocks.findIndex((b, k) => k < start && prims(b).some((p) => p.tag === "module introduction"));
				if (mi >= 0) {
					const fb = DataService.Data.InputDocRules.content_start.content_start_fallback_directives ?? [];
					const el = blocks.findIndex((b, k) => k < mi && prims(b).some((p) => fb.includes(p.directive)));
					const to = el >= 0 ? el : mi;
					run?.AddNote("info", "DocxExtractor",
						`Content opened ${el >= 0 ? "at the first structural tag" : "at the [MODULE INTRODUCTION]"} ahead of the template's [MODULE INTRODUCTION] — the overview and introduction before the first [Lesson content] are content, not front matter (content_start.module_intro_rescue).`);
					start = to;
				}
			}
		}
		// A LESSON BEFORE THE FIRST «[Title]» IS NEVER FRONT MATTER: with no literal [TITLE BAR], the first «[Title]» may be a heading in the
		// middle of a lesson, and the lessons before it would be trimmed. When a numbered lesson marker lies before such a start, the
		// document opens at the first structural red span. Data content_start.lesson_before_title; env LESSONFIRST_OFF.
		const lbtCfg = DataService.Data.InputDocRules.content_start?.lesson_before_title;
		if (start > 0 && normaliser && lbtCfg && lbtCfg.enabled !== false
			&& !/\[\s*title bar\s*\]/.test(Utils.Fold(blocks[start].text ?? ""))
			&& !(typeof process !== "undefined" && process.env && process.env[lbtCfg.env ?? "LESSONFIRST_OFF"])) {
			const les = new RegExp(lbtCfg.lesson_pattern, "iu");
			const at = blocks.findIndex((b, k) => k < start && b.kind === "para" && les.test(String(b.text ?? "").trim()));
			if (at >= 0) {
				run?.AddNote("info", "DocxExtractor", "Content opened at the first lesson marker — it stands before the first [Title], which is a heading inside a lesson (lesson_before_title).");
				start = at;
			}
		}
		if (start >= 0) result = blocks.slice(start);

		// last chance (data rule content_start_fallback_directives): the
		// first red span resolving to a structural directive opens the
		// document — some templates begin at a bare [H1] (EXPFUN06).
		if (result === null) {
			const rules = DataService.Data.InputDocRules;
			const fallback = rules.content_start.content_start_fallback_directives ?? [];
			if (normaliser && fallback.length) {
				const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
				const idx = blocks.findIndex((b) => b.kind === "para"
					&& [...b.text.matchAll(RED)].some((m) =>
						fallback.includes(normaliser.Parse(m[1]).primary?.directive)));
				if (idx >= 0) {
					run?.AddNote("warn", "DocxExtractor",
						"No [TITLE BAR]/[Fundamental content] opener — content started at the first structural tag instead; check the first page for stray front-matter.");
					result = blocks.slice(idx);
				}
			}
		}

		if (result === null) {
			run?.AddNote("warn", "DocxExtractor",
				"No content-start tag found at all — converting ALL blocks; front-matter may leak into the output. Review the source template.");
			result = blocks;
		}

		// A PAGE-LAYOUT table that traps a speech bubble beside an
		// [Activity] dissolves into ordinary stacked blocks (the human's own
		// answer). Runs BEFORE the bracket repair below, so a dissolved cell's
		// "Activity]" typo is repaired like any other paragraph's.
		result = this.DissolveBubbleLayoutTables(result, normaliser, run);
		// …and an activity whose tag asks for a hint slider in its note gives its numbered click-arrow steps as slider rows
		result = this.NoteSliderSteps(result, normaliser, run);
		// …and a widget's table whose first cell opens with the activity and its own heading and lead-in lines gives those lines
		// back to the page, ahead of the table (PeelActivityLead).
		result = this.PeelActivityLead(result, normaliser, run);

		// a word the writer gave a colour stays in its sentence (see WordColours).
		result = this.WordColours(result, run);
		result = this.InlineHints(result, run);

		// A tag the writer typed in BLACK at the head of a paragraph is re-marked red (see PromoteBlackLeadTags).
		result = this.PromoteBlackLeadTags(result, normaliser, run);
		this.#journalActivityLine(result, run);
		this.#personaLines(result, run);
		result = this.#alertLinkBrackets(result, run);
		// a button the writer asked for in black words, with its address (see ReadBlackButtonRequests).
		result = this.ReadBlackButtonRequests(result, run);
		// a plain «Knowledge» / «Practices» line in the overview heads its menu tab (see HeadOverviewTabs).
		result = this.HeadOverviewTabs(result, run);
		// the writer's «[bold] words [end bold]» pair bolds its words (see BoldTagPairs).
		result = this.BoldTagPairs(result, run);
		// each on its own switch, so that holding one off leaves the others on
		result = this.InlineFormatPairs(result, run);
		result = this.SpentBulletRequest(result, run);
		// An UNBRACKETED red supervisor label at a paragraph head is the [Supervisor note] tag (PromoteRedLabelTags).
		result = this.PromoteRedLabelTags(result, run);
		// The letters a red tag run caught from the word after it return to the word (ReturnTagLetterSpill).
		result = this.ReturnTagLetterSpill(result, run);
		// The writer's separator punctuation between a tag and its words is part of the tag (DropTagSeparator).
		result = this.DropTagSeparator(result, run);

		// Some writers accidentally drop the opening square bracket off a tag
		// — e.g. typing "H2] Know:" instead of "[H2] Know:". Repair that here,
		// once, before any other part of the pipeline reads these blocks.
		return this.RepairContentTags(result, normaliser, run);
	};

	/**
	 * THE BLACK-TYPED TAG. Only RED text is scanned for [tags], so a structural tag the
	 * writer typed in BLACK at the head of a paragraph — `[H3] Knowledge Check` (AGH1006), `[H1] Develop a digital
	 * technologies outcome…` (DTC1005), `[Image or something similar – https://unsplash…]` (DTC1005), `[Video 1] A Māori
	 * Creation Story… https://youtu.be/…` (CEDR203) — would ship as literal learner text. When the leading
	 * bracket (after optional ** / __ emphasis) is one the normaliser resolves to a tag in the data list, that token is
	 * re-marked as the red run the writer meant — every downstream reader then sees an ordinary red tag. A paragraph that
	 * already opens red is untouched; table cells are not touched (the layout-cell renderer reads a bracket in any colour).
	 * Data InputDocRules.red_runs.black_lead_tag {enabled, env, tags}; env BLACKLEADTAG_OFF.
	 */
	/**
	 * THE UNBRACKETED SUPERVISOR LABEL (as in MXEO102). A paragraph whose FIRST red run
	 * opens with an unbracketed supervisor label ("Supervisor’s Notes: Support your ākonga …" typed wholly red; "Supervisor
	 * note:" before black text or alone) is the writer's [Supervisor note]: rewritten as the red tag + the paragraph's
	 * remaining words (red or black) as black text, so the supervisor-note box builds it. Skipped when the remainder holds a
	 * bracketed tag. Data InputDocRules.red_runs.red_label_tag {label_pattern, tag}; env REDLABEL_OFF.
	 */
	static PromoteRedLabelTags(blocks, run = null) {
		const cfg = DataService?.Data?.InputDocRules?.red_runs?.red_label_tag;
		if (!cfg || cfg.enabled === false || !cfg.label_pattern) return blocks;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "REDLABEL_OFF"]) return blocks;
		const labRe = new RegExp(cfg.label_pattern, "iu");
		const OPEN = "\u{1f534}[RED TEXT]", CLOSE = "[/RED TEXT]\u{1f534}";
		let n = 0;
		for (const b of blocks) {
			if (!b || b.kind !== "para" || !b.text) continue;
			const t = String(b.text);
			const lead = t.match(/^\s*\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/u);
			if (!lead || !labRe.test(lead[1])) continue;
			const plain = t.split(OPEN).join(" ").split(CLOSE).join(" ");
			const rest = plain.replace(/^\s+/, "").replace(labRe, "").replace(/\s+/g, " ").trim();
			if (/\[[^\]]*\]/.test(rest)) continue;
			b.text = `${OPEN} [${cfg.tag ?? "Supervisor note"}] ${CLOSE}${rest ? " " + rest : ""}`;
			n++;
		}
		if (n) run?.AddNote("info", "DocxExtractor", `${n} unbracketed red supervisor label(s) read as the writer's [${cfg.tag ?? "Supervisor note"}] tag (red_label_tag).`);
		return blocks;
	};

	/**
	 * THE LETTERS A RED TAG CAUGHT FROM ITS WORD. The writer's red run ends one or two letters into the word after the tag
	 * («[H3] T» + «e ao Māori»): those letters go back to the black text, so the tag reads as the bare tag and the word is
	 * whole. Paragraphs and table cells alike. Data InputDocRules.red_runs.tag_letter_spill {pattern}; env TAGSPILL_OFF.
	 */
	static ReturnTagLetterSpill(blocks, run = null) {
		const cfg = DataService?.Data?.InputDocRules?.red_runs?.tag_letter_spill;
		if (!cfg || cfg.enabled === false || !cfg.pattern) return blocks;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "TAGSPILL_OFF"]) return blocks;
		const re = new RegExp(cfg.pattern, "gu");
		const deny = cfg.deny_tag_pattern ? new RegExp(cfg.deny_tag_pattern, "i") : null;
		let n = 0;
		const back = (m0, head, letters) => (deny && deny.test(head) ? m0 : `${head}[/RED TEXT]\u{1f534}${letters}`);
		const fix = (s) => typeof s === "string" ? s.replace(re, (...a) => { const r = back(...a); if (r !== a[0]) n++; return r; }) : s;
		for (const b of blocks) {
			if (!b) continue;
			if (b.kind === "para" && b.text) b.text = fix(b.text);
			else if (b.kind === "table" && Array.isArray(b.rows)) {
				b.rows = b.rows.map((r) => Array.isArray(r) ? r.map(fix) : r);
				if (b.text) b.text = String(b.text).replace(re, back);
			}
		}
		if (n) run?.AddNote("info", "DocxExtractor", `${n} letter run(s) a red tag caught from the word after it returned to the word (tag_letter_spill).`);
		return blocks;
	};

	/**
	 * THE TAG'S SEPARATOR PUNCTUATION. «[H1]: 1.1» typed with the colon in the red run, or «[Image]: low angle shot …» with
	 * it in the black text, would ship a heading or line opening «: ». The separator after the tag's last bracket goes, in
	 * paragraphs and table cells. Data InputDocRules.red_runs.tag_separator {red_pattern, black_pattern}; env TAGSEP_OFF.
	 */
	static DropTagSeparator(blocks, run = null) {
		const cfg = DataService?.Data?.InputDocRules?.red_runs?.tag_separator;
		if (!cfg || cfg.enabled === false) return blocks;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "TAGSEP_OFF"]) return blocks;
		// [pattern, what the matched separator becomes]: the red run's end keeps its closing marker; the black lead loses it;
		// the separator inside a red run before the tag's red words becomes one space
		const res = [[cfg.red_pattern, (h) => `${h.replace(/\s*$/, " ")}[/RED TEXT]\u{1f534}`], [cfg.black_pattern, (h) => h],
			[cfg.red_lead_pattern, (h) => `${h} `]].filter(([p]) => p).map(([p, f]) => [new RegExp(p, "gu"), f]);
		let n = 0;
		const fix = (s) => {
			if (typeof s !== "string") return s;
			let out = s;
			for (const [re, f] of res) out = out.replace(re, (m0, head) => { n++; return f(head); });
			return out;
		};
		for (const b of blocks) {
			if (!b) continue;
			if (b.kind === "para" && b.text) b.text = fix(b.text);
			else if (b.kind === "table" && Array.isArray(b.rows)) {
				b.rows = b.rows.map((r) => Array.isArray(r) ? r.map(fix) : r);
				if (b.text) { const k = n; b.text = fix(b.text); n = k; }
			}
		}
		if (n) run?.AddNote("info", "DocxExtractor", `${n} separator(s) between a tag and its words dropped (tag_separator).`);
		return blocks;
	};

	/** A black line that only asks for a button and gives its address («[Please include button to link to this doc] URL»)
	 *  is the writer's [Button]: the button is built unwired (a draft address is never made live) and a red note keeps the
	 *  request and the address. Data red_runs.black_button_request; env BLACKBTNASK_OFF. */
	/** «[bold] words [end bold]», typed as two red tags around black words, is bold formatting: the words are bolded
	 *  where they stand, in their own line. Any other tag in the opener's red run stays. Data red_runs.inline_bold_tags;
	 *  env INLINEBOLDTAG_OFF. */
	static BoldTagPairs(blocks, run = null) {
		const c = DataService?.Data?.InputDocRules?.red_runs?.inline_bold_tags;
		if (!c || c.enabled === false || !c.pattern || (typeof process !== "undefined" && process.env && process.env[c.env ?? "INLINEBOLDTAG_OFF"])) return blocks;
		const re = new RegExp(c.pattern, "giu");
		let n = 0;
		const fix = (s) => (typeof s !== "string" ? s : s.replace(re, (w, head, words, tail) => {
			const t = words.replace(/\*\*|__/g, "").trim();
			if (!t) return w;
			n++;
			const lead = head.trim() ? `\u{1f534}[RED TEXT] ${head.trim()} [/RED TEXT]\u{1f534}` : "";
			return `${lead}${/^\s/.test(words) ? " " : ""}**${t}**${/^[:;,.!?]/.test(tail) ? "" : (/\s$/.test(words) ? " " : "")}${tail}`;
		}));
		for (const b of blocks) {
			if (!b) continue;
			if (typeof b.text === "string") b.text = fix(b.text);
			if (b.kind === "table" && Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(fix) : r));
		}
		if (n) run?.AddNote("info", "DocxExtractor", `${n} «[bold] … [end bold]» pair(s) read as bold words (inline_bold_tags).`);
		return blocks;
	};

	/** A bare «[bold]» or «[italics]» at the head of a bulleted line whose words the writer has already formatted asks
	 *  for nothing: the tag is dropped and the line stays a list item. Data red_runs.spent_bullet_request; env BULLETSPENT_OFF. */
	static SpentBulletRequest(blocks, run = null) {
		const c = DataService?.Data?.InputDocRules?.red_runs?.spent_bullet_request;
		if (!c || c.enabled === false || !Array.isArray(c.patterns) || (typeof process !== "undefined" && process.env && process.env[c.env ?? "BULLETSPENT_OFF"])) return blocks;
		const rules = c.patterns.map((p) => new RegExp(p, "iu"));
		let n = 0;
		const line = (l, bulleted) => {
			if (!l.includes("\u{1f534}") || !(bulleted || /^\s*•/u.test(l))) return l;
			for (const re of rules) { const out = l.replace(re, "$1"); if (out !== l) { n++; return out; } }
			return l;
		};
		const byLine = (s, bulleted) => (typeof s !== "string" ? s : s.split("\n").map((l) => line(l, bulleted)).join("\n"));
		for (const b of blocks) {
			if (!b) continue;
			if (typeof b.text === "string") b.text = byLine(b.text, b.list === "bullet");
			if (b.kind === "table" && Array.isArray(b.rows)) b.rows = b.rows.map((row) => (Array.isArray(row) ? row.map((cell) => byLine(cell, false)) : row));
		}
		if (n) run?.AddNote("info", "DocxExtractor", `${n} formatting tag(s) already done at the head of a bulleted line dropped (spent_bullet_request).`);
		return blocks;
	};

	/** A hint whose words stand in its tag, typed in a sentence, stays in the sentence (red_runs.inline_hint; env HINTSENTENCE_OFF); a mark
	 *  typed half in black and half in red is one mark (red_runs.split_mark; env SPLITMARK_OFF). */
	static InlineHints(blocks, run = null) {
		const rr = DataService?.Data?.InputDocRules?.red_runs, on = (c, e) => c && c.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[c.env ?? e]);
		const h = rr?.inline_hint, w = rr?.split_mark, H = on(h, "HINTSENTENCE_OFF"), W = on(w, "SPLITMARK_OFF");
		const noteTag = typeof process !== "undefined" && process.env && process.env.PROOFONECOL_OFF ? null : /^[^\p{L}\[]{0,4}note\s+to\s+CS\b/iu;
		if (!H && !W && !noteTag) return blocks;
		const re = H ? new RegExp("(\\S[^\\n]*?)[ \\t]*" + h.tag + "[ \\t]*([?.!,;:]?)", "giu") : null, half = W ? new RegExp(w.pattern, "giu") : null, whole = W ? new RegExp(w.whole, "i") : null;
		const fix = (s) => {
			if (typeof s !== "string" || !s.includes("\u{1f534}")) return s;
			let out = s;
			if (H) out = out.replace(re, (m, before, text, stop) => (/[\p{L}\p{N}?.!]/u.test(before.replace(/\u{1f534}\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}/gu, "")) ? before.trimEnd() + stop + " \uE0B2" + text.trim() + "\uE0B3" : m));
			if (W) out = out.replace(half, (m, a, red, z) => (whole.test((a + z).trim()) ? red + "[" + a + z : m));
			return out;
		};
		const cell = (x) => (typeof x === "string" ? (W && x.includes("\u{1f534}") ? x.replace(half, (m, a, red, z) => (whole.test((a + z).trim()) ? red + "[" + a + z : m)) : x) : x);
		// a line to Creative Services that names a heading tag («Note to CS: … made into an [H3] heading») opens no heading (table_wrappers one_column; env PROOFONECOL_OFF)
		for (const b of blocks) {
			if (noteTag && typeof b?.text === "string" && noteTag.test(b.text)) b.text = b.text.replace(/\[\s*(h[1-6])\s*\]/gi, "$1");
			if (b && typeof b.text === "string") b.text = fix(b.text);
			if (W) for (const r of b?.rows ?? []) if (Array.isArray(r)) r.forEach((x, k) => { if (typeof x === "string") r[k] = cell(x); else if (x && typeof x.text === "string") x.text = cell(x.text); });
		}
		return blocks;
	}

	/** The hint's button where it was typed and its words under the line (red_runs.inline_hint); plain in the hand-off. */
	static HintReplace(text, plain = false) {
		if (text == null) return text;
		const s = String(text);
		if (!/[\uE0B2\uE0B3]/.test(s)) return s;
		if (plain) return s.replace(/\uE0B2/g, "[hint: ").replace(/\uE0B3/g, "]");
		const c = DataService?.Data?.InputDocRules?.red_runs?.inline_hint ?? {}, box = (t) => Utils.FillTemplate(c.content, { text: t.trim() });
		const out = s.replace(/(=")([^"]*)(")/g, (m, a, v, b) => a + v.replace(/\uE0B2[^\uE0B3]*\uE0B3/g, "").trim() + b)
			.replace(/(<(p|li|td|h[2-6])\b[^>]*>)((?:(?!<\/\2>)[\s\S])*?\uE0B2(?:(?!<\/\2>)[\s\S])*)(<\/\2>)/g, (m, o, tag, body, z) => {
				const words = [];
				const line = body.replace(/\uE0B2([^\uE0B3]*)\uE0B3/g, (x, t) => { words.push(box(t)); return c.button; });
				return /^(?:p|h\d)$/.test(tag) ? o + line + z + "\n" + words.join("\n") : o + line + "\n" + words.join("\n") + z;
			});
		const page = out.replace(/\uE0B2([^\uE0B3]*)\uE0B3/g, (x, t) => c.button + "\n" + box(t)).replace(/[\uE0B2\uE0B3]/g, "")
			.replace(c.answer_after ? new RegExp(c.answer_after, "gi") : /$^/g, c.answer_note ?? "$&");   // an answer typed after its hint is never printed to the learner
		// three or more such questions in a row, sharing a few answers, are the drop-down quiz the published page has (inline_hint.drop_run)
		const d = DataService?.Data?.EmitTemplates?.interactive_builders?.dropDown, r = c.drop_run;
		if (!r || !d?.unit) return page;
		return page.replace(new RegExp("(?:" + r.row + "\\s*){" + r.min_rows + ",}", "g"), (run) => {
			const rows = [...run.matchAll(new RegExp(r.row, "g"))].map((m) => ({ q: m[1], hint: m[2], a: m[3].trim() })), set = [...new Set(rows.map((x) => x.a))];
			if (set.length < 2 || set.length > r.max_choices) return run;
			return Utils.FillTemplate(d.container_open, { autocheck: "" }) + "\n" + rows.map((x) => '<div class="row">\n<div class="col-md-8 col-12">\n' + x.q + "\n" + x.hint + '\n</div>\n<div class="col-md-4 col-12 dropQuestion">\n'
				+ Utils.FillTemplate(d.unit, { answer: String(set.indexOf(x.a) + 1), placeholder: d.placeholder_text, options: set.map((o) => Utils.FillTemplate(d.option, { option: o })).join("\n") }) + "\n</div>\n</div>").join("\n") + "\n" + r.close + "\n";
		});
	}

	static #colourNames = ["primary", "secondary", "tertiary"].flatMap((x) => [1, 2, 3, 4, 5].map((n) => x + "-" + n));

	/** «subject [word highlighter: tertiary-3]», typed red: the word stays in its sentence, between the colour's sentinels
	 *  (U+E026, the colour's own character from U+E030, the word, U+E027). Data red_runs.word_colours; env WORDCOLOUR_OFF. */
	static WordColours(blocks, run = null) {
		const c = DataService?.Data?.InputDocRules?.red_runs?.word_colours;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "WORDCOLOUR_OFF"])) return blocks;
		const O = "\u{1f534}[RED TEXT]", Z = "[/RED TEXT]\u{1f534}", tag = new RegExp(c.tag, "iu"), all = new RegExp(c.tag, "giu");
		const join = new RegExp("\\s*\\[\\/RED TEXT\\]\\u{1f534}(\\s*)\\u{1f534}\\[RED TEXT\\]\\s*(?=" + c.tag + ")", "giu");
		const runs = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		let n = 0;
		const fix = (s) => {
			if (typeof s !== "string" || !tag.test(s)) return s;
			return s.replace(join, " ").replace(runs, (w, body, at, whole) => {
				if (!tag.test(body)) return w;
				let out = "", from = 0;
				for (const m of body.matchAll(all)) {
					const before = body.slice(from, m.index), cut = before.lastIndexOf("]") + 1, held = before.slice(0, cut).trim(), word = before.slice(cut);
					from = m.index + m[0].length;
					if (held) out += O + " " + held + " " + Z;
					if (!/[\p{L}\p{N}]/u.test(word)) continue;
					n++;
					const lead = /^[\s*]*/.exec(word)[0], core = word.slice(lead.length).trimEnd();
					out += (/[\p{L}\p{N}]$/u.test(out.replace(/[\uE0B0\uE0B1]/g, "")) || /\s/.test(lead) ? " " : "") + "\uE0B0" + String.fromCharCode(0xE030 + this.#colourNames.indexOf((m[1] + "-" + m[2]).toLowerCase())) + core + "\uE0B1";
				}
				const rest = body.slice(from);
				if (rest.trim()) out += /[[\]]/.test(rest) ? O + rest + Z : " " + rest.trim();
				const prev = whole.slice(0, at).replace(/\*+$/, "").slice(-1), next = whole.slice(at + w.length).replace(/^\*+/, "").slice(0, 1);
				return (/[\p{L}\p{N}+,]/u.test(prev) && !/^\s/.test(out) ? " " : "") + (/^\s?$/.test(prev) ? out.trimStart() : out).trimEnd() + (/[\p{L}\p{N}+(]/u.test(next) ? " " : "");
			});
		};
		const cell = (x) => (typeof x === "string" ? fix(x) : x && typeof x === "object" && typeof x.text === "string" ? { ...x, text: fix(x.text) } : x);
		const walk = (list) => { for (const b of list) { if (!b) continue; if (typeof b.text === "string") b.text = fix(b.text); if (Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(cell) : r)); } };
		walk(blocks);
		if (n) run?.AddNote("info", "DocxExtractor", `${n} word(s) given a colour by the writer kept in their sentence (word_colours).`);
		return blocks;
	}

	/** A table whose every row opens with an audio button is a list of examples: no heading row, and the words beside the button go where
	 *  the next cell opens with them (they name the sound file). Data audio_example_rows; env AUDIOROWS_OFF. */
	static AudioExampleRows(html) {
		const c = DataService?.Data?.InputDocRules?.audio_example_rows;
		if (!html || !c || c.enabled === false || !html.includes('class="audioButton"') || (typeof process !== "undefined" && process.env && process.env[c.env ?? "AUDIOROWS_OFF"])) return html;
		const say = (x) => x.replace(/<[^>]*>/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();
		return html.replace(/<table class="table table-bordered">(?:(?!<\/?table)[\s\S])*<\/table>/g, (t) => {
			const rows = t.match(/<tr>[\s\S]*?<\/tr>/g) ?? [];
			if (!rows.length || !rows.every((r) => /^<tr>\s*<t[hd]>\s*(?:<p>\s*)?<div class="audioButton"/.test(r) && (r.match(/<t[hd]\b/g) ?? []).length > 1)) return t;
			let k = 0;
			return t.replace(/<tr>[\s\S]*?<\/tr>/g, (r) => {
				let x = k++ ? r : r.replace(/<(\/?)th\b/g, "<$1td");
				const cells = x.match(/<td>[\s\S]*?<\/td>/g) ?? [];
				cells.forEach((cell, y) => {
					const b = /<div class="audioButton"[^>]*><\/div>/.exec(cell), own = b ? say(cell) : "", next = " " + say(cells[y + 1] ?? "") + " ";
					if (own && own.split(" ").every((w) => next.includes(" " + w + " "))) x = x.replace(cell, () => "<td>\n" + b[0] + "\n</td>");
				});
				return x;
			});
		});
	}

	/** The colour sentinels become the coloured word LAST (PageAssembler, after UnderReplace); inside an attribute or the title, and
	 *  in the hand-off (plain), the word stands alone. The table or the lines that hold one take the wrapper's class. */
	static ColourReplace(text, plain = false) {
		if (text == null) return text;
		const s = String(text);
		if (!/[\uE0B0\uE0B1]/.test(s)) return s;
		const strip = (x) => x.replace(/\uE0B0[\uE030-\uE03F]?|\uE0B1/g, "");
		if (plain) return strip(s);
		const c = DataService?.Data?.InputDocRules?.red_runs?.word_colours ?? {}, cls = c.wrapper_class ?? "wordHighlighter";
		let out = s.replace(/(=")([^"]*)(")/g, (m, a, v, b) => a + strip(v) + b).replace(/<title>[\s\S]*?<\/title>|<!--[\s\S]*?-->/g, strip);
		out = out.replace(/\uE0B0([\uE030-\uE03F])([^\uE0B0\uE0B1]*)\uE0B1/g, (m, k, word) => Utils.FillTemplate(c.span, { colour: this.#colourNames[k.charCodeAt(0) - 0xE030], word }));
		out = strip(out);
		out = out.replace(/<div class="table-responsive">(?:(?!<\/table>)[\s\S])*<\/table>/g, (t) => (/<span colour=/.test(t) ? t.replace('class="table-responsive"', `class="table-responsive ${cls}"`) : t));
		return out.replace(/(?:^[ \t]*<p>(?:(?!<\/p>|<div)[\s\S])*<span colour=(?:(?!<\/p>|<div)[\s\S])*<\/p>[ \t]*(?:\n|$))+/gm, (t) => (`<div class="${cls}">\n${t.replace(/\n?$/, "\n")}</div>\n`));
	}

	/** The same pair typed on its own in the middle of a line, bold or italics: the words are formatted where they
	 *  stand and the line stays whole. Data red_runs.inline_format_pairs; env INLINEPAIR_OFF. */
	static InlineFormatPairs(blocks, run = null) {
		const c = DataService?.Data?.InputDocRules?.red_runs?.inline_format_pairs;
		if (!c || c.enabled === false || !Array.isArray(c.pairs) || (typeof process !== "undefined" && process.env && process.env[c.env ?? "INLINEPAIR_OFF"])) return blocks;
		let n = 0;
		const rules = c.pairs.map((p) => ({ mark: p.mark, re: new RegExp(p.pattern, "giu") }));
		const fix = (s) => {
			if (typeof s !== "string" || !s.includes("\u{1f534}")) return s;
			let out = s;
			for (const r of rules) {
				out = out.replace(r.re, (w, words, endRun, offset, whole) => {
					const t = words.replace(/\*+/g, "").trim();
					if (!t) return w;
					n++;
					const before = whole.slice(Math.max(0, offset - 1), offset);
					const after = whole.slice(offset + w.length, offset + w.length + 1);
					const lead = /^\s/.test(words) || /[\p{L}\p{N},.;:]/u.test(before) ? " " : "";
					// a space the writer left inside either red tag, or at the end of the words, stays a space
					const tail = /^[\p{L}\p{N}(]/u.test(after) && (/\s$/.test(words) || /\s{2}/.test(endRun) || t.length > 3) ? " " : "";
					// words the writer already formatted keep their own formatting: only the two tags are spent
					const own = r.mark === "**" ? words.includes("**") : /(?<!\*)\*(?!\*)/.test(words);
					return `${lead}${own ? words.trim() : `${r.mark}${t}${r.mark}`}${tail}`;
				});
			}
			return out;
		};
		// only in a list line (list_line_pattern, or a paragraph the document itself numbers or bullets): elsewhere such a
		// tag can be what ends the interactive above it
		const listLine = new RegExp(c.list_line_pattern ?? "^\\s*•", "u");
		const byLine = (s, isList) => (typeof s !== "string" ? s : s.split("\n").map((l) => (isList || listLine.test(l) ? fix(l) : l)).join("\n"));
		// the lines just after a click-and-drop request keep their tags: that widget reads its own lines by them
		const holds = c.leave_after_pattern ? new RegExp(c.leave_after_pattern, "iu") : null;
		let leave = 0;
		for (const b of blocks) {
			if (!b) continue;
			if (holds && typeof b.text === "string" && holds.test(b.text)) { leave = c.leave_after_blocks ?? 8; continue; }
			if (leave > 0) { leave--; continue; }
			if (typeof b.text === "string") b.text = byLine(b.text, b.list === "bullet");
			if (b.kind === "table" && Array.isArray(b.rows)) b.rows = b.rows.map((row) => (Array.isArray(row) ? row.map((cell) => byLine(cell, false)) : row));
		}
		if (n) run?.AddNote("info", "DocxExtractor", `${n} bold or italics tag pair(s) read as formatting (inline_format_pairs).`);
		return blocks;
	};

	static HeadOverviewTabs(blocks, run = null) {
		const c = DataService?.Data?.InputDocRules?.red_runs?.plain_overview_tab_heading;
		if (!c || c.enabled === false || !c.line_pattern || (typeof process !== "undefined" && process.env && process.env[c.env ?? "PLAINKPTAB_OFF"])) return blocks;
		const line = new RegExp(c.line_pattern, "i"), open = new RegExp(c.overview_pattern, "iu"), close = new RegExp(c.close_pattern, "iu");
		// only an overview that types BOTH lines, so a single word in running text is never taken
		let inside = false; const hits = [];
		for (const b of blocks) {
			const t = String(b?.text ?? "");
			if (open.test(t)) { inside = true; continue; }
			if (inside && close.test(t)) break;
			if (inside && b?.kind === "para" && !t.includes("\u{1f534}") && line.test(t.replace(/\*|__/g, "").trim())) hits.push(b);
		}
		if (new Set(hits.map((b) => b.text.replace(/\*|__/g, "").trim().toLowerCase())).size < 2) return blocks;
		for (const b of hits) b.text = `\u{1f534}[RED TEXT] [H3] [/RED TEXT]\u{1f534}${b.text.replace(/\*|__/g, "").trim()}`;
		run?.AddNote("info", "DocxExtractor", "plain «Knowledge» / «Practices» lines in the overview read as its tab headings (plain_overview_tab_heading).");
		return blocks;
	};

	static ReadBlackButtonRequests(blocks, run = null) {
		const c = DataService?.Data?.InputDocRules?.red_runs?.black_button_request;
		if (!c || c.enabled === false || !c.pattern || (typeof process !== "undefined" && process.env && process.env[c.env ?? "BLACKBTNASK_OFF"])) return blocks;
		const re = new RegExp(c.pattern, "iu");
		let n = 0;
		for (let i = 0; i < blocks.length; i++) {
			const b = blocks[i];
			if (!b || b.kind !== "para" || !b.text || b.text.includes("\u{1f534}")) continue;
			const m = String(b.text).replace(/\s*\[LINK:[^\]]*\]/g, "").trim().match(re);
			if (!m) continue;
			const red = (t) => `\u{1f534}[RED TEXT] ${t} [/RED TEXT]\u{1f534}`;
			const note = String(c.note).replace("{request}", () => m[1].trim()).replace("{url}", () => m[2]);
			blocks.splice(i, 1, { ...b, text: red("[Button]") + " " + c.label, links: [] }, { ...b, text: red(note), links: [] });
			i++; n++;
		}
		if (n) run?.AddNote("info", "DocxExtractor", `${n} button request(s) typed in black read as the writer's [Button], left unwired (black_button_request).`);
		return blocks;
	};

	// «[alert.top.] (link) (link) The sentence …»: the bracketed addresses repeat links the sentence's own words carry; they
	// leave the tag's line, so the sentence stays the alert's (alert_link_brackets; env ALERTLINKPARENS_OFF)
	static #alertLinkBrackets(blocks, run = null) {
		const c = DataService.Data.InputDocRules.alert_link_brackets;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "ALERTLINKPARENS_OFF"])) return blocks;
		const re = new RegExp(c.pattern, "iu");
		const bare = (u) => String(u ?? "").trim().replace(/\/+$/, "").toLowerCase();
		let n = 0;
		for (const b of blocks) {
			if (!b || b.kind !== "para" || !b.text) continue;
			const m = b.text.match(re);
			if (!m) continue;
			const typed = m[2].match(/https?:\/\/[^\s)\u{1f534}]+/gu) ?? [];
			const linked = new Set((b.links ?? []).map((l) => bare(l?.target)));
			if (!typed.length || !typed.every((u) => linked.has(bare(u)))) continue;
			b.text = m[1] + m[3] + b.text.slice(m[0].length);
			n++;
		}
		if (n) run?.AddNote("info", "DocxExtractor", `${n} box tag(s) followed by bracketed addresses the sentence already links: the addresses leave the tag's line (alert_link_brackets).`);
		return blocks;
	};

	// A PATHWAYS PERSONA TYPED AS LOOSE LINES. «[Pathways persona: Māia] address», «[Audio item 2] request», «[Transcript] words …»,
	// «[End transcript]», each on its own line, is the persona the same lines in one table cell are: they become that cell, which the
	// persona reader takes. Any other line in the run leaves it as it was (data tables.persona_lines; env PERSONALINES_OFF)
	static #personaLines(blocks, run = null) {
		const rules = DataService?.Data?.InputDocRules, c = rules?.tables?.persona_lines;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "PERSONALINES_OFF"])) return;
		const tm = rules.table_markers ?? {}, brk = tm.in_cell_line_break ?? " / ";
		const pc = DataService.Data.EmitTemplates?.interactive_builders?.pathwaysPersona ?? {};
		const names = { ...Object.fromEntries(Object.keys(pc.personas ?? {}).map((k) => [k, k])), ...(pc.name_aliases ?? {}) };
		const O = "\u{1f534}[RED TEXT] ", X = " [/RED TEXT]\u{1f534}", red = (t) => O + t + X;
		const hover = new RegExp(c.hover_pattern, "giu");
		// a line as { tag, words }: its leading red spans (a tag may reach us in two pieces) and the words after them
		const read = (b) => {
			if (b?.kind !== "para") return null;
			// a hover typed over a word of the talk («kuia [hover trigger: grandmother]») is marked as the inline renderer reads it
			const text = String(b.text ?? "").replace(hover, (_, w, d) => `\uE005${w}\uE006\uE000${d.trim().replace(/^\p{Ll}/u, (x) => x.toUpperCase())}\uE001`);
			const m = /^\s*((?:\u{1f534}\[RED TEXT\][^\u{1f534}]*\[\/RED TEXT\]\u{1f534}\s*)*)([\s\S]*)$/u.exec(text);
			return { tag: m[1].replace(/\u{1f534}|\[\/?RED TEXT\]/gu, "").replace(/\s+/g, " ").trim(), words: m[2].trim() };
		};
		const [pRe, aRe, tRe, eRe] = [c.persona_pattern, c.audio_pattern, c.transcript_pattern, c.end_pattern].map((p) => new RegExp(p, "iu"));
		let n = 0;
		for (let i = 0; i < blocks.length; i++) {
			const p = read(blocks[i]), pm = p && pRe.exec(p.tag);
			const name = pm && names[pm[1].replace(/\s+/g, "").normalize("NFC")];
			if (!name || !new RegExp(c.address_pattern, "i").test(p.words)) continue;
			const lines = [];
			let j = i + 1, item = null, talk = false, done = false, after = null;
			for (; j < blocks.length && j - i <= (c.max_lines ?? 40); j++) {
				const l = read(blocks[j]);
				if (!l) break;
				if (!l.tag && !l.words) continue;
				if (!item) {
					const am = aRe.exec(l.tag);
					if (!am) break;
					item = am[1]; lines.push(red(`[Pathways persona: ${name}]`), red(`[Audio item ${item}]`) + l.words);
				} else if (!talk) {
					if (!tRe.test(l.tag)) break;
					talk = true; lines.push(red("[Transcript]") + l.words);
				} else if (eRe.test(l.tag)) {
					// the next line's tag and words may share the closing tag's paragraph («[End transcript] / [Body] Flip the cards …»): they stay
					const rest = l.tag.replace(eRe, "").trim();
					done = !l.words || !!rest;
					if (rest) after = { ...blocks[j], text: red(rest) + " " + l.words };
					break;
				} else if (l.tag || /\u{1f534}/u.test(l.words)) break;
				else lines.push(l.words);
			}
			if (!done) continue;
			const b = blocks[i], rows = [[lines.join(brk)]];
			const links = blocks.slice(i, j + 1).flatMap((x) => x.links ?? []);
			const t = { kind: "table", rows, links, rowLinks: [links], wtPage: b.wtPage, text: [tm.open, `${tm.row_prefix}${rows[0][0]}`, tm.close].join("\n") };
			if (!InteractiveBuilder.PathwaysPersonas(t)) continue;
			blocks.splice(i, j - i + 1, t, ...(after ? [after] : []));
			n++;
		}
		if (n) run?.AddNote("info", "DocxExtractor", `${n} Pathways persona(s) typed as loose lines read as their one-cell form (tables.persona_lines).`);
	}

	// a journal tag, the activity's number and its title on a loose line are the numbered activity box's opener
	// (data tables.journal_activity_line; env JOURNALLINEACT_OFF)
	static #journalActivityLine(blocks, run = null) {
		const c = DataService?.Data?.InputDocRules?.tables?.journal_activity_line;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "JOURNALLINEACT_OFF"])) return;
		const re = new RegExp(c.opener_pattern, "siu"), need = new RegExp(c.needs_pattern, "i");
		let n = 0;
		for (const b of blocks) {
			const m = b?.kind === "para" && b.text && need.test(b.text) ? b.text.match(re) : null;
			if (!m || !need.test(m[1])) continue;
			b.text = "\u{1f534}[RED TEXT] [Activity " + m[2] + "] [/RED TEXT]\u{1f534}" + m[3].trim();
			n++;
		}
		if (n) run?.AddNote("info", "DocxExtractor", `${n} journal activity line(s) with the activity's number read as its box opener (tables.journal_activity_line).`);
	};

	static PromoteBlackLeadTags(blocks, normaliser, run = null) {
		const cfg = DataService?.Data?.InputDocRules?.red_runs?.black_lead_tag;
		if (!normaliser || !cfg || cfg.enabled === false) return blocks;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "BLACKLEADTAG_OFF"]) return blocks;
		const allow = new Set((cfg.tags ?? []).map((t) => String(t).toLowerCase()));
		// a black box tag at a paragraph head (data box_tags; env BLACKBOXTAG_OFF)
		const bx = cfg.box_tags;
		const bxOn = !!bx && bx.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[bx.env ?? "BLACKBOXTAG_OFF"]);
		if (bxOn) for (const t of bx.tags ?? []) allow.add(String(t).toLowerCase());
		const re = new RegExp(cfg.head_pattern ?? "^(\\s*)(\\*\\*|__)?\\[([^\\[\\]\\u{1f534}]{1,200})\\]", "u");
		// THE BLACK-TYPED STRUCTURAL MARKER (a black [MODULE INTRODUCTION] / [LESSON N] / [End page] at a paragraph
		// head, one or two emphasis wrappers allowed) is the writer's tag too; a [TITLE BAR] never is (AR-4's sub-document).
		// Data red_runs.black_lead_tag.structural; env BLACKSTRUCT_OFF.
		const st = cfg.structural;
		const stOn = !!st && st.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[st.env ?? "BLACKSTRUCT_OFF"]);
		const stAllow = stOn ? new Set((st.tags ?? []).map((t) => String(t).toLowerCase())) : null;
		const stRe = stOn ? new RegExp(st.head_pattern ?? "^(\\s*)((?:\\*\\*|__){1,2})?\\[([^\\[\\]\\u{1f534}]{1,200})\\]", "u") : null;
		const tagOf = (inner) => { try { return normaliser.Parse("[" + inner + "]")?.primary?.tag ?? null; } catch { return null; } };
		// a numbered activity tag typed in black is the writer's activity tag (data activity_tags; env BLACKACTTAG_OFF)
		const at = cfg.activity_tags;
		const atOn = !!at && at.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[at.env ?? "BLACKACTTAG_OFF"]);
		const atRe = atOn ? new RegExp(at.pattern, "i") : null;
		const atMore = atOn ? new RegExp(at.more_brackets, "u") : null;
		const tagsOf = (inner) => { try { return (normaliser.Parse("[" + inner + "]")?.tags ?? []).map((x) => String(x.tag ?? "").toLowerCase()); } catch { return []; } };
		const red = (w) => "\u{1f534}[RED TEXT] [" + w + "] [/RED TEXT]\u{1f534}";
		let n = 0, nS = 0;
		const boxes = [];
		for (const b of blocks) {
			if (!b || b.kind !== "para" || !b.text || /^\s*\u{1f534}/u.test(b.text)) continue;
			let m = b.text.match(re);
			const tag = m ? tagOf(m[3]) : null;
			if (atOn && m && atRe.test(m[3]) && tagsOf(m[3]).includes(at.tag)) {
				let tags = red(m[3]), rest = b.text.slice(m[0].length);
				for (let x; (x = rest.match(atMore)); rest = rest.slice(x[0].length)) if (!new RegExp(at.silent_brackets, "i").test(x[2])) tags += (x[1] || " ") + red(x[2]);
				b.text = m[1] + tags + (m[2] ?? "") + rest;
				// the same title typed again as the next line's heading is printed once (activity_tags.repeat_heading)
				const bare = (s) => String(s ?? "").replace(/[*_]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
				const nx = blocks.slice(blocks.indexOf(b) + 1).find((x) => x && (x.kind !== "para" || String(x.text ?? "").trim()));
				const rh = nx?.kind === "para" && bare(rest) ? String(nx.text).match(new RegExp(at.repeat_heading, "iu")) : null;
				if (rh && bare(rh[1]) === bare(rest)) nx.text = "";
				n++;
				continue;
			}
			// an accordion tag typed in black («[Accordion 1] Sleep and teenage wellbeing») is the writer's tag (accordion_tags; env BUBNEXTTAG_OFF)
			const ac = cfg.accordion_tags;
			if (ac && ac.enabled !== false && m && new RegExp(ac.pattern, "i").test(m[3])
				&& !(typeof process !== "undefined" && process.env && process.env[ac.env ?? "BUBNEXTTAG_OFF"])) {
				b.text = m[1] + red(m[3]) + (m[2] ?? "") + b.text.slice(m[0].length);
				n++;
				continue;
			}
			if (!tag || !allow.has(String(tag).toLowerCase())) {
				const m2 = stRe ? b.text.match(stRe) : null;
				const t2 = m2 ? tagOf(m2[3]) : null;
				if (!t2 || !stAllow.has(String(t2).toLowerCase())) continue;
				let rest = b.text.slice(m2[0].length);
				let wrap = m2[2] ?? "";
				if (/^\s*(?:\*\*|__)*\s*$/.test(rest)) { rest = ""; wrap = ""; }   // only the closing wrappers remain
				b.text = m2[1] + "\u{1f534}[RED TEXT] [" + m2[3] + "] [/RED TEXT]\u{1f534}" + wrap + rest;
				nS++;
				continue;
			}
			// a box tag may be read as another spelling (box_tags.read_as: a black side alert is a plain alert)
			let word = bxOn ? bx.read_as?.[String(tag).toLowerCase()] ?? m[3] : m[3];
			// … and a black side alert keeps its side: the right-hand box (box_tags.side_read_as; env BLACKSIDE_OFF)
			const sra = bx?.side_read_as;
			if (bxOn && sra && sra.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[sra.env ?? "BLACKSIDE_OFF"])
				&& sra.tags?.[String(tag).toLowerCase()]) { word = sra.tags[String(tag).toLowerCase()]; b._sideBlack = sra; }
			// a black box tag with its heading's level after it («[Alert] [H3] Lesson summary»): both are tags (box_tags.heading_after; env BLACKBOXHEAD_OFF)
			const ha = bx?.heading_after, hm = bxOn && ha?.enabled && (bx.tags ?? []).includes(String(tag).toLowerCase()) && !(typeof process !== "undefined" && process.env && process.env[ha.env]) ? new RegExp(ha.pattern, "iu").exec(b.text.slice(m[0].length)) : null;
			if (hm) b.text = m[1] + red(word) + " " + red(hm[1]) + (m[2] ?? "") + b.text.slice(m[0].length + hm[0].length);
			else b.text = m[1] + "\u{1f534}[RED TEXT] [" + word + "] [/RED TEXT]\u{1f534}" + (m[2] ?? "") + b.text.slice(m[0].length);
			n++;
			if (bxOn && (bx.tags ?? []).includes(String(tag).toLowerCase()) && bx.end_before) boxes.push(b);
		}
		// a black «[END]» typed at the end of a sentence is the writer's closing marker, never printed (side_read_as.trailing_end)
		const te = bxOn && bx?.side_read_as && bx.side_read_as.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[bx.side_read_as.env ?? "BLACKSIDE_OFF"]) ? bx.side_read_as.trailing_end : null;
		if (te) {
			const ter = new RegExp(te, "i");
			for (const b of blocks) if (b?.kind === "para" && typeof b.text === "string" && !/\u{1f534}/u.test(b.text.slice(-12))) b.text = b.text.replace(ter, "$1");
		}
		// a one-line black box ends before a bare link typed after it (box_tags.end_before)
		for (const b of boxes) {
			let k = blocks.indexOf(b) + 1;
			while (k < blocks.length && blocks[k]?.kind === "para" && !String(blocks[k].text ?? "").trim()) k++;
			// a side box ends at a video typed after it by that video's own tag, so it stays a side box
			if (blocks[k]?.kind === "para" && b._sideBlack && new RegExp(b._sideBlack.video_url, "iu").test(String(blocks[k].text ?? ""))) {
				blocks[k].text = "\u{1f534}[RED TEXT] [Video] [/RED TEXT]\u{1f534}" + String(blocks[k].text).trim();
				continue;
			}
			if (blocks[k]?.kind === "para" && new RegExp(bx.end_before, "iu").test(String(blocks[k].text ?? ""))) blocks.splice(k, 0, { ...b, text: `\u{1f534}[RED TEXT] [${bx.end_tag ?? "End alert"}] [/RED TEXT]\u{1f534}` });
		}
		if (n) run?.AddNote("info", "DocxExtractor", `${n} tag(s) typed in black at a paragraph head read as the writer's red tag.`);
		if (nS) run?.AddNote("info", "DocxExtractor", `${nS} structural marker(s) typed in black at a paragraph head read as the writer's red tag (black_lead_tag.structural).`);
		return blocks;
	};

	/**
	 * DROPS THE MEDIA-LIST PREAMBLE OF A COMBINED DOCUMENT.
	 *
	 * WHY: in a combined "Writers Template + Media List" docx the media-list
	 * section opens after the last content page with a red "MEDIA LIST"
	 * heading, the red "Please supply details for ALL external media …"
	 * instruction and a plain-text copyright-clearance bullet ("If a specific
	 * third-party item/image is crucial to your writing, then please submit
	 * this for early copyright clearance …" with its sharepoint link), and
	 * only then the media TABLE. Excluding the table alone would let the
	 * preamble flow into the last lesson page: the two red runs would become
	 * Writers Notes and the bullet would render as learner-facing body text.
	 * The human gold never ships it.
	 *
	 * HOW: walking BACKWARDS from the media table, a paragraph block that is
	 * blank, whose folded text (red markers stripped) equals a phrases_exact
	 * entry, or contains a phrases_contains entry, is part of the preamble;
	 * the walk stops at the first block matching none, and at max_blocks.
	 * The preamble and the table are removed together; at least one phrase
	 * hit is required (blank lines alone never trigger it). A separate Media
	 * List docx is untouched by construction: its table is not among the
	 * Writers Template's own blocks, so the walk never starts.
	 *
	 * The TAIL: the template's SUBMISSION CHECKLIST ("Have you: ☐ Completed
	 * Section A …") often follows the table and would otherwise render as
	 * learner-facing text (the gold never ships it). It is dropped with the table
	 * when the first non-blank block after the table opens with a
	 * tail_start_phrases entry AND every block to the end of the document is a
	 * paragraph carrying no red span that resolves to a structural tag other
	 * than [body] — the PageSplitter AR-5 substance test — so a media table
	 * placed MID-document (MXFUN01/02/03: Phase 2 content follows it) keeps its
	 * tail by construction.
	 *
	 * Data: Input_Doc_Rules.media_list_preamble   Env toggle: MLPREAMBLE_OFF
	 *
	 * @param {Object[]} blocks - the WT's blocks (after TrimFrontMatter)
	 * @param {Object|null} tableBlock - the media table block, if any
	 * @param {ConversionRun|null} run - surfacing
	 * @param {TagNormaliser|null} normaliser - for the tail's substance test
	 * @param {Object|null} legacyTable - the table-only exclusion (the mediaSource's
	 *        table block, whichever document it came from); the OFF path drops
	 *        exactly that and nothing else
	 * @returns {Object[]} blocks minus the table, its preamble and its tail
	 */
	static TrimMediaListPreamble(blocks, tableBlock, run = null, normaliser = null, legacyTable = tableBlock) {
		const cfg = DataService.Data.InputDocRules.media_list_preamble;
		const on = cfg && cfg.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.MLPREAMBLE_OFF);
		if (!on) return blocks.filter((b) => b !== legacyTable);
		const withoutTable = blocks.filter((b) => b !== tableBlock && b !== legacyTable);
		const idx = tableBlock ? blocks.indexOf(tableBlock) : -1;
		const exact = (cfg.phrases_exact ?? []).map((p) => Utils.Fold(String(p)));
		// the media-list heading that carries the guide's link (phrases_contains_more; env MLHOWTO_OFF)
		const pcm = cfg.phrases_contains_more;
		const pcmOn = !!pcm && pcm.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[pcm.env || "MLHOWTO_OFF"]);
		const contains = [...(cfg.phrases_contains ?? []), ...(pcmOn ? (pcm.phrases ?? []) : [])].map((p) => Utils.Fold(String(p)));
		const maxBack = cfg.max_blocks ?? 8;
		const RED = /\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu;
		const REDSPAN = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		// red markers and the extractor's **bold** / *italic* / __link__ markers are
		// not words — "**SUBMISSION CHECKLIST**" must read as "submission checklist"
		// a stray writer tag typed before the template's heading («[Body] MEDIA LIST») is not part of it
		// (heading_lead_tag; env MLLEADTAG_OFF)
		const leadTag = cfg.heading_lead_tag !== false
			&& !(typeof process !== "undefined" && process.env && process.env.MLLEADTAG_OFF);
		const folded = (b) => {
			let s = String(b.text ?? "").replace(RED, " ").replace(/[*_]+/g, "");
			if (leadTag) s = s.replace(/^\s*(?:\[[^\]\n]{1,20}\]\s*)+(?=\S)/, "");
			return Utils.Fold(s);
		};
		const isPhrase = (b) => {
			if (b.kind !== "para") return false;
			const t = folded(b);
			return !!t && (exact.includes(t) || contains.some((p) => t.includes(p)));
		};
		const isBlank = (b) => b.kind === "para" && !folded(b);
		const isPreamble = (b) => isBlank(b) || isPhrase(b);
		// A writer's OWN note to the designer inside the media-list section ("Designer
		// and Copyright: many of the requested images are taken as a still shot …",
		// TWHK901; "Note- I have added the twinkl resource links …", ENGI401) is a block
		// made only of red spans that resolve to no structural tag: the walk passes
		// OVER it (so the boilerplate before it is still found) but KEEPS it — it is
		// the writer's instruction, which renders as the standing Writers Note.
		const structuralAny = new Set(["ELEMENT", "INTERACTIVE", "CONTAINER_OPEN", "CONTAINER_CLOSE", "PAGE_BOUNDARY", "SECTION_MARKER"]);
		const isRedNote = (b) => {
			if (!normaliser || b.kind !== "para") return false;
			const raw = String(b.text ?? "");
			if (!raw.trim() || raw.replace(REDSPAN, "").trim()) return false;   // black words → not a pure note
			for (const m of raw.matchAll(REDSPAN)) {
				const p = normaliser.Parse(m[1]).primary;
				if (p && structuralAny.has(p.directive)) return false;
			}
			return true;
		};
		// A short plain LABEL the writer puts on a media table ("Phase 1" / "Phase 2",
		// MXFUN03) is part of the media-list section: passed over BETWEEN the table and
		// the preamble (never above the preamble — a short line there is content).
		const labelMax = cfg.label_max_words ?? 3;
		const isShortLabel = (b) => {
			if (b.kind !== "para" || isPreamble(b)) return false;
			const n = folded(b).split(" ").filter(Boolean).length;
			return n > 0 && n <= labelMax && !/\u{1f534}/u.test(String(b.text ?? ""));
		};
		// a SECOND media table (the writer split the list by phase) is recognised by
		// the same column test the media-list parser uses
		const isMediaTable = (b) => b.kind === "table" && typeof MediaListParser !== "undefined"
			&& !!MediaListParser.FindMediaTable([b]);
		const keep = new Set();   // pass-through red notes inside the walked range
		let start, end, tailFrom, nExtra = 0, headed = false;
		if (idx >= 0) {
			// ---- the preamble: walk backwards from the table ----------------------
			start = idx;
			let seenPhrase = false;
			while (start > 0 && idx - start < maxBack) {
				const b = blocks[start - 1];
				if (isPhrase(b)) { seenPhrase = true; start--; continue; }
				if (isBlank(b)) { start--; continue; }
				if (isRedNote(b)) { keep.add(b); start--; continue; }
				if (!seenPhrase && isShortLabel(b)) { start--; continue; }
				break;
			}
			// a run of blank lines / labels / notes alone is never a preamble — one phrase hit is required
			if (!blocks.slice(start, idx).some(isPhrase)) { start = idx; keep.clear(); }
			end = idx;
			// ---- further media tables directly after the first ---------------------
			if (cfg.tail_extra_media_tables !== false) {
				let k = idx + 1, last = idx;
				while (k < blocks.length && (isBlank(blocks[k]) || isShortLabel(blocks[k]) || isMediaTable(blocks[k]))) {
					if (isMediaTable(blocks[k])) last = k;
					k++;
				}
				if (last > idx) { nExtra = last - idx; end = last; }
			}
			tailFrom = end + 1;
		} else {
			// ---- no media table in this document: the heading + preamble alone -----
			// (the table is in a separate Media List docx — the CHFUN family; the WT
			// still carries the template's 'MEDIA LIST' heading and its instructions)
			if (cfg.no_table_heading === false) return withoutTable;
			const h = blocks.findIndex((b) => b.kind === "para" && exact.includes(folded(b)));
			if (h < 0) return withoutTable;
			let e = h;
			while (e + 1 < blocks.length && e - h < maxBack) {
				const b = blocks[e + 1];
				if (isPreamble(b)) { e++; continue; }
				if (isRedNote(b)) { keep.add(b); e++; continue; }
				break;
			}
			// the heading alone is not enough — a boilerplate phrase must follow it
			if (!blocks.slice(h + 1, e + 1).some((b) => !keep.has(b) && isPhrase(b) && contains.some((p) => folded(b).includes(p)))) return withoutTable;
			start = h; end = e; tailFrom = e + 1; headed = true;
		}
		// ---- the tail: the submission checklist to the end of the document ----
		let nTail = 0;
		if (cfg.tail_drop !== false && normaliser) {
			const tailStarts = (cfg.tail_start_phrases ?? []).map((p) => Utils.Fold(String(p)));
			const structural = new Set(cfg.tail_structural_directives
				?? ["ELEMENT", "INTERACTIVE", "CONTAINER_OPEN", "CONTAINER_CLOSE", "PAGE_BOUNDARY", "SECTION_MARKER"]);
			const tail = blocks.slice(tailFrom);
			const firstText = tail.map(folded).find((t) => t) ?? "";
			const opensTail = tailStarts.some((p) => firstText.startsWith(p));
			const hasSubstance = (b) => {
				if (b.kind !== "para") return true;
				for (const m of String(b.text ?? "").matchAll(REDSPAN)) {
					const p = normaliser.Parse(m[1]).primary;
					if (p && structural.has(p.directive) && p.tag !== "body") return true;
				}
				return false;
			};
			if (opensTail && tail.length && !tail.some(hasSubstance)) { nTail = blocks.length - tailFrom; end = blocks.length - 1; }
		}
		if (!headed && start >= idx && end <= idx) return withoutTable;
		const nPre = headed ? (end - start + 1 - nTail - keep.size) : (idx - start - keep.size);
		const plural = (n) => `${n} block${n === 1 ? "" : "s"}`;
		run?.AddNote("info", "DocxExtractor",
			`Media-list boilerplate dropped: ${plural(nPre)} `
			+ (headed ? "of the media-list heading and preamble (no media table recognised in this document)" : "before the media table")
			+ (nExtra ? ` and ${plural(nExtra)} after it (a second media table)` : "")
			+ (nTail ? ` and ${plural(nTail)} after it (the submission checklist)` : "")
			+ (keep.size ? `; ${keep.size} writer note${keep.size === 1 ? "" : "s"} in that section kept` : "")
			+ ` — the template's own instructions, not content.`);
		return blocks.filter((b, k) => b !== tableBlock && b !== legacyTable && (keep.has(b) || k < start || k > end));
	};

	/**
	 * THE TEMPLATE'S SUBMISSION CHECKLIST NEVER SHIPS, wherever it sits.
	 *
	 * The Writers Template's own checklist for the writer ("SUBMISSION CHECKLIST" /
	 * "Have you:" / "☐ Checked the resource code is correct?" …) is dropped by the
	 * media-list tail rule only when it is the first thing after the media table; a
	 * writer's note between the two, or a checklist the tail rule does not reach, lets
	 * it ship on the last lesson page (the human build never shows it). A paragraph
	 * matching heading_pattern leaves the content with the run of paragraphs after it
	 * that are blank or checklist lines (line_exact / line_phrases), provided at least
	 * min_lines of them are checklist lines; the first other block ends the run.
	 *
	 * Data media_list_preamble.submission_checklist; env CHECKLIST_OFF.
	 */
	static DropSubmissionChecklist(blocks, run = null) {
		const cfg = DataService.Data.InputDocRules.media_list_preamble?.submission_checklist;
		if (!cfg || cfg.enabled === false
			|| (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "CHECKLIST_OFF"])) return blocks;
		const RED = /\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu;
		const folded = (b) => Utils.Fold(String(b?.text ?? "").replace(RED, " ").replace(/[*_~]+/g, ""));
		const head = new RegExp(cfg.heading_pattern ?? "^submission checklist\\b", "i");
		const exact = new Set((cfg.line_exact ?? []).map((p) => Utils.Fold(String(p))));
		const phrases = (cfg.line_phrases ?? []).map((p) => Utils.Fold(String(p)));
		const isLine = (t) => exact.has(t) || phrases.some((p) => t.includes(p));
		const drop = new Set();
		for (let i = 0; i < blocks.length; i++) {
			if (blocks[i]?.kind !== "para" || !head.test(folded(blocks[i]))) continue;
			const run_ = [blocks[i]];
			let lines = 0, k = i + 1;
			for (; k < blocks.length; k++) {
				const b = blocks[k];
				if (b?.kind !== "para") break;
				const t = folded(b);
				if (t && !isLine(t)) break;
				if (t) lines++;
				run_.push(b);
			}
			if (lines < (cfg.min_lines ?? 2)) continue;
			for (const b of run_) drop.add(b);
			i = k - 1;
		}
		if (!drop.size) return blocks;
		run?.AddNote("info", "DocxExtractor",
			`The template's submission checklist dropped (${drop.size} block${drop.size === 1 ? "" : "s"}) — the writer's own checklist, not content.`);
		return blocks.filter((b) => !drop.has(b));
	};

	/**
	 * DISSOLVES A PAGE-LAYOUT TABLE THAT TRAPS A SPEECH BUBBLE.
	 *
	 * WHAT PROBLEM THIS SOLVES:
	 * One writer family (TEDC402) lays a whole lesson activity out inside a
	 * two-column table — the [Activity] with its heading/instructions in one cell,
	 * the character picture + [speech bubble] in the other. The bubble's collector
	 * would take the whole table, meet the [Activity] marker, and correctly
	 * conclude "not a bubble layout" — so BOTH cells would ship inside a developer
	 * hand-off box. The human developer's own answer is to THROW THE TABLE AWAY:
	 * the finished page ships the two cells as two ordinary stacked blocks in
	 * reading order — a normal activity box, then a normal bubble row
	 * (TEDC402-1.0).
	 *
	 * HOW: a qualifying table's cells become ordinary paragraph blocks, one block
	 * per cell in reading order, with the in-cell line-break marker restored to a
	 * plain newline (the soft-break form every downstream reader already
	 * handles). Every existing mechanism then does the rest: the [Activity] opener
	 * opens its box, and the [Image]+[speech bubble] cell is EXACTLY the one-
	 * paragraph avatar dialect the no-table bubble builder already builds
	 * on this very module's free-body pages.
	 *
	 * THE FENCE: a table dissolves ONLY when its red spans resolve to BOTH an
	 * ACTIVITY-family CONTAINER_OPEN marker AND a speech-bubble INTERACTIVE
	 * invocation. "Activity marker alone" would fire on many tables — the
	 * bilingual TRR embedded-activity tables, the fundamentals accordion/slide
	 * tables, CEDO501's quiz tables — every one of which must STAY a table. A
	 * table carrying any PAGE_BOUNDARY / SECTION_MARKER span never dissolves
	 * (exposing an in-cell [End page] to the page splitter would churn pagination
	 * — the ENGS202 page-opener class stays exactly as it is).
	 *
	 * The SECOND qualifying shape needs no proxy at all: a ONE-ROW ONE-CELL table
	 * has no second cell for data to sit in, so an activity marker inside one is a
	 * box the writer drew, not widget data (ENGI400, HPFUN903, TEDC402 — the human
	 * ships no table). Reo modules are excluded (reoMode routes tables through the
	 * bilingual handlers). The wider test "any INTERACTIVE invocation, not just a
	 * bubble" is NOT used: it would also catch genuine DATA tables (CEDO501's quiz
	 * grids, flipCard front/back tables, drag-and-drop option grids, the TRR
	 * English|Te Reo pairs). The tag is not the discriminator.
	 *
	 * Data: Input_Doc_Rules.tables.bubble_layout_dissolve (+ .single_cell).
	 * Env: SBLAYOUT_OFF (whole rule) / SBSINGLECELL_OFF (the single-cell arm alone).
	 *
	 * @param {Object[]} blocks - content blocks (tables carry .rows / .rowLinks)
	 * @param {TagNormaliser|null} normaliser - resolves the cell spans (required)
	 * @param {ConversionRun|null} run - note surfacing
	 * @returns {Object[]} a new block list with qualifying tables dissolved
	 */
	/**
	 * THE ACTIVITY'S OWN LINES TYPED IN ITS WIDGET'S TABLE. A writer types the activity in the first cell of the widget's table —
	 * «[Activity] 1A / [H3] What went wrong? / [Body] Something has gone wrong. What's the issue? / Match the example to the issue: /
	 * [drag and drop …]» with the widget's data in the cells and rows after it (TEDC401 1.0, ENGC402 3.0, ENGC302 3.0, ENGI400 1.0).
	 * The whole table went to the widget's hand-off box, so the page lost the activity's heading and lead-in; the human builds the
	 * box with them and the widget after. When the first cell opens with an explicit activity opener the writer typed («[Activity …]»)
	 * and has at least one line of the activity's own before the first widget tag, those lines (the opener included) become ordinary
	 * blocks ahead of the table, one a line, and the table keeps the first cell from the widget tag on. The cell's side-channels stay
	 * aligned: its paragraph list is cut at the same line (a cell whose paragraphs do not line up one for one with its lines is left
	 * whole), its numbered lines and answer marks keep only the remainder's (a mark's place re-counted), its pictures stay with the
	 * table. A page boundary or section marker among the lines, a reo module (excluded prefixes) and a cell with no widget tag are
	 * left as they were.
	 * Data: Input_Doc_Rules.tables.activity_lead_peel. Env: ACTLEADPEEL_OFF.
	 * @param {Object[]} blocks - content blocks
	 * @param {TagNormaliser|null} normaliser - resolves the cell spans (required)
	 * @param {ConversionRun|null} run - note surfacing
	 * @returns {Object[]} a new block list
	 */
	/**
	 * A JOURNAL ACTIVITY TYPED AS A ONE-CELL TABLE (the Pathways writers: «[Learning journal] 3E: Showing manaakitanga /
	 * [Body] Go to your journal … / [Button] Go to your journal») is its own numbered activity box: the table becomes the
	 * activity's opener, its lines and its close. Only for the listed series. Data tables.journal_activity_table;
	 * env JOURNALACTTABLE_OFF.
	 * @returns {Object[]|null} the replacement paragraphs, or null
	 */
	static #journalActivityTable(b, segs, run, tm) {
		const c = DataService?.Data?.InputDocRules?.tables?.journal_activity_table;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "JOURNALACTTABLE_OFF"])) return null;
		if (!(c.series_prefixes ?? []).some((p) => String(run?.moduleCode ?? "").startsWith(p))) return null;
		if (b.rows.length !== 1 || b.rows[0].length !== 1) return null;
		let m = new RegExp(c.opener_pattern, "iu").exec(String(segs[0]).trim());
		let bareHit = false;
		// the same box typed with the bare «[journal]» tag (tables.journal_activity_table.bare_tag; env in its block)
		const bt = c.bare_tag;
		if (!m && bt && bt.enabled !== false && bt.opener_pattern && !(typeof process !== "undefined" && process.env && process.env[bt.env ?? "JOURNALBARE_OFF"])) {
			m = new RegExp(bt.opener_pattern, "iu").exec(String(segs[0]).trim());
			if (m) bareHit = true;
		}
		// the same box opened by the dropbox tag (tables.journal_activity_table.dropbox_tag; env in its block)
		const dx = c.dropbox_tag;
		if (!m && dx && dx.enabled !== false && dx.opener_pattern && !(typeof process !== "undefined" && process.env && process.env[dx.env ?? "DBXJOURNALTABLE_OFF"])) {
			m = new RegExp(dx.opener_pattern, "iu").exec(String(segs[0]).trim());
		}
		// …or by the journal tag with an engagement-trigger tag after it (tables.journal_activity_table.trigger_tag; env in its block)
		const tt = c.trigger_tag;
		if (!m && tt && tt.enabled !== false && tt.opener_pattern && !(typeof process !== "undefined" && process.env && process.env[tt.env ?? "JOURNALTRIGGER_OFF"])) {
			m = new RegExp(tt.opener_pattern, "iu").exec(String(segs[0]).trim());
		}
		if (!m) return null;
		const para = (text) => ({ kind: "para", text, links: (b.rowLinks?.[0] ?? []).filter((l) => l && l.text && text.includes(String(l.text))), wtPage: b.wtPage, list: "", listLevel: 0 });
		const O = "\u{1f534}[RED TEXT] ", X = " [/RED TEXT]\u{1f534}";
		const out = [para(`${O}[Activity ${m[1]}]${X}${m[2].trim()}`)];
		// the cell's Word-numbered lines stay numbered (the extractor marks every cell list «• »; block.cellNumbered names the numbered
		// ones): PWY1006's «1. Think about different experiences …» / «2. Fill out the table …» are the box's numbered steps, as
		// published. Data tables.journal_activity_table.numbered_lines; env JOURNALOL_OFF.
		const _nl = c.numbered_lines;
		const _nums = (_nl && _nl.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[_nl.env ?? "JOURNALOL_OFF"])
			&& Array.isArray(b.cellNumbered?.[0]?.[0])) ? new Set(b.cellNumbered[0][0].map((x) => String(x).trim())) : null;
		for (const s of segs.slice(1)) if (String(s).trim()) {
			const t = String(s).trim();
			out.push(para(_nums && _nums.has(t) ? t.replace(/^\u2022\s+/, "1. ") : t));
		}
		// the bare-tag box ends with its journal button when the cell types none (bare_tag.journal_button; env JOURNALBARECLOSE_OFF)
		const jb = bareHit ? bt.journal_button : null;
		if (jb && jb.enabled !== false && jb.line && !(typeof process !== "undefined" && process.env && process.env[jb.env ?? "JOURNALBARECLOSE_OFF"])
			&& !segs.slice(1).some((s) => new RegExp(jb.has_button_pattern ?? "\\[\\s*button\\b", "iu").test(String(s)))) out.push(para(jb.line));
		out.push(para(`${O}[End activity]${X}`));
		return out;
	}

	/**
	 * THE ACTIVITY TYPED AS A ONE-CELL TABLE THAT OPENS WITH ITS INTERACTIVE'S TAG («[Typing self-check] 3B: Careful proofreading /
	 * [Body] … / …»): the first line becomes the numbered box's opener, the table keeps the interactive's tag and content, and the
	 * box closes where the table ends. Data tables.widget_activity_table; env WIDGETACTTABLE_OFF.
	 * @returns {Object[]|null} the replacement blocks, or null
	 */
	static #widgetActivityTable(b, segs, run, brk, tm, prims) {
		const c = DataService?.Data?.InputDocRules?.tables?.widget_activity_table;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "WIDGETACTTABLE_OFF"])) return null;
		const m = new RegExp(c.opener_pattern, "isu").exec(String(segs[0]));
		if (!m) return null;
		const tagWords = m[1].replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\s+/g, " ").trim();
		if (!/^\[/.test(tagWords) || new RegExp(c.skip_pattern, "i").test(tagWords)) return null;
		const O = "\u{1f534}[RED TEXT] ", X = " [/RED TEXT]\u{1f534}";
		const linksFor = (s) => (b.rowLinks?.[0] ?? []).filter((l) => l && l.text && String(s).includes(String(l.text)));
		const para = (text) => ({ kind: "para", text: String(text).trim(), links: linksFor(text), wtPage: b.wtPage, list: "", listLevel: 0 });
		const co = new RegExp(c.co_tag_pattern, "i").test(tagWords);
		const lift = new RegExp(c.lift_pattern, "isu"), end = new RegExp(c.end_pattern, "isu");
		// A DRAG AND DROP OVER AN INNER TABLE OF COLUMNS: the last line is the inner table's own first cell, every line before it the
		// activity's text; they stand above the tag, and the table keeps its first row (widget_activity_table.columns_below; env DNDCELLWORDS_OFF)
		const cb = c.columns_below;
		const cbOn = !!cb && cb.enabled !== false && !co && b.rows[0].length === (cb.columns ?? 2) && segs.length > 2 && new RegExp(cb.tags, "i").test(tagWords)
			&& !segs.slice(1, -1).some((x) => /\u{1f534}/u.test(String(x).replace(new RegExp(cb.plain_tags, "giu"), "")))
			&& !(typeof process !== "undefined" && process.env && process.env[cb.env ?? "DNDCELLWORDS_OFF"]);
		let k = 1;
		if (cbOn) k = segs.length - 1;
		else if (!new RegExp(c.no_lift_tags, "i").test(tagWords)) while (k < segs.length && lift.test(segs[k])) k++;
		const out = [para(`${O}[Activity ${m[2]}]${co ? " " + tagWords : ""}${X}${m[3].trim()}`), ...segs.slice(1, k).map(para)];
		out[0]._widgetActivity = true;
		if (b.comments) out[0].comments = b.comments;
		const keep = segs.map((s, i) => i).slice(k).filter((i) => !end.test(segs[i]));
		// beside a table of several columns the tag stands on its own line, as the same activity typed loose has it
		const ownLine = cbOn || (!co && b.rows[0].length > 1 && new RegExp(c.own_line_tags, "i").test(tagWords));
		// a second wholly bold row names the sort's columns: the rows above it are the learner's reading table, shown before the widget
		let tagNow = tagWords, rowsNow = b.rows;
		if (cbOn && cb.second_heads !== false) {
			const bold = (r) => r.every((x) => /^\s*\*\*[^*]+\*\*\s*$/.test(String(x)));
			const own = [segs.at(-1), ...b.rows[0].slice(1)], at = bold(own) ? b.rows.findIndex((r, i) => i > 1 && bold(r)) : -1;
			if (at > 1 && b.rows.length - at > 2 && new RegExp(cb.sort_cue, "i").test(segs.slice(1, -1).join(" "))) {
				const top = [own, ...b.rows.slice(1, at).map((x) => x.slice())], cut = (n, x, y) => (Array.isArray(b[n]) ? { [n]: b[n].slice(x, y) } : {});
				out.push({ kind: b.kind, _readingTable: true, rows: top, links: b.links, wtPage: b.wtPage, ...cut("rowLinks", 0, at),
					text: [tm.open, ...top.map((x) => `${tm.row_prefix}${x.join(tm.column_separator)}`), tm.close].join("\n") });
				rowsNow = b.rows.slice(at);
				tagNow = tagWords.replace(new RegExp(cb.tags, "i"), (t) => t + " " + cb.sort_word);
			}
		}
		if (ownLine) out.push(para(`${O}${tagNow}${X}`));
		if (rowsNow !== b.rows) {
			const at = b.rows.length - rowsNow.length, nb = { kind: b.kind, rows: rowsNow.map((x) => x.slice()), links: b.links, wtPage: b.wtPage };
			for (const n of ["rowLinks", "cellParas", "cellNumbered", "cellMarks"]) if (Array.isArray(b[n])) nb[n] = b[n].slice(at);
			nb.text = [tm.open, ...nb.rows.map((x) => `${tm.row_prefix}${x.join(tm.column_separator)}`), tm.close].join("\n");
			out.push(nb, para(`${O}[End activity]${X}`));
			run?.AddNote("info", "DocxExtractor", `a one-cell activity table opening «${tagWords} ${m[2]}» read as activity box ${m[2]}: the rows over its second bold row are a reading table, the rest its sort (widget_activity_table.columns_below).`);
			return out;
		}
		const tagLine = co || ownLine ? [] : [`${O}${tagWords}${X}`];
		const rest = [...tagLine, ...keep.map((i) => segs[i])];
		if (rest.some((s) => String(s).trim()) || b.rows.length > 1 || b.rows[0].length > 1) {
			const nb = { ...b, rows: b.rows.map((x) => x.slice()) };
			nb.rows[0][0] = rest.join(brk);
			delete nb.comments;
			// a table that opens with a known interactive's own tag is that interactive, not the box's unnamed data table
			if (!co && !ownLine && prims(`${O}${tagWords}${X}`).some((x) => x.p?.directive === "INTERACTIVE")) nb._widgetActivityTable = true;
			nb.text = [tm.open, ...nb.rows.map((x) => `${tm.row_prefix}${x.join(tm.column_separator)}`), tm.close].join("\n");
			const side = (name, fn) => { if (!Array.isArray(b[name]?.[0])) return; nb[name] = b[name].map((x) => (Array.isArray(x) ? x.slice() : x)); nb[name][0][0] = fn(b[name][0][0]); };
			side("cellParas", (x) => (Array.isArray(x) && x.length === segs.length ? [...tagLine, ...keep.map((i) => x[i])] : null));
			const restText = rest.join(brk), prefix = segs.slice(0, k).join(brk) + brk;
			side("cellNumbered", (x) => (Array.isArray(x) && x.some((s) => restText.includes(s)) ? x.filter((s) => restText.includes(s)) : null));
			side("cellMarks", (x) => (Array.isArray(x) ? x.filter((mk) => !mk || typeof mk.nth !== "number" || Utils.CountOccurrences(restText, mk.text) > 0)
				.map((mk) => (mk && typeof mk.nth === "number" ? { ...mk, nth: Math.max(0, mk.nth - Utils.CountOccurrences(prefix, mk.text)) } : mk)) : x));
			out.push(nb);
		}
		out.push(para(`${O}[End activity]${X}`));
		run?.AddNote("info", "DocxExtractor", `a one-cell activity table opening «${tagWords} ${m[2]}» read as activity box ${m[2]} holding its interactive (tables.widget_activity_table).`);
		return out;
	}

	/**
	 * AN ACTIVITY TYPED INSIDE A LAYOUT CELL, with a picture or tip in the cell beside it («[Activity 4C] / heading / body /
	 * button / [end activity] ║ [image] …»), is the writer's activity box: its cell's lines become ordinary lines (closed by
	 * the writer's own end tag, or one added), and the other cells' lines follow it. Only a one-row table holding no
	 * interactive, no page break. Data tables.cell_activity_table; env CELLACTTABLE_OFF.
	 * @returns {Object[]|null} the replacement paragraphs, or null
	 */
	static #cellActivityTable(b, segs, run, brk, prims, headNext) {
		const c = DataService?.Data?.InputDocRules?.tables?.cell_activity_table;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "CELLACTTABLE_OFF"])) return null;
		if ((c.exclude_code_prefixes ?? []).some((p) => String(run?.moduleCode ?? "").startsWith(p))) return null;
		if (b.rows.length !== 1 || b.rows[0].length < 2 || b.rows[0].length > (c.max_cells ?? 3)) return null;
		const first = prims(segs[0])[0];
		if (!first || first.p?.tag !== "activity" || !new RegExp(c.opener_pattern, "iu").test(String(first.raw ?? ""))) return null;
		const cells = b.rows[0].map((x) => String(x ?? "").split(brk));
		const all = cells.flat().flatMap((x) => prims(x));
		if (all.some((x) => x.p && (x.p.directive === "INTERACTIVE" || x.p.directive === "PAGE_BOUNDARY" || x.p.directive === "SECTION_MARKER" || (c.never_tags ?? []).includes(x.p.tag)))) return null;
		if (cells.slice(1).flat().some((x) => prims(x).some((y) => y.p?.tag === "activity"))) return null;
		if (!cells[0].slice(1).some((x) => prims(x).some((y) => (c.content_tags ?? []).includes(y.p?.tag)))) return null;
		const para = (text) => ({ kind: "para", text: text.trim(), links: (b.rowLinks?.[0] ?? []).filter((l) => l && l.text && text.includes(String(l.text))), wtPage: b.wtPage, list: "", listLevel: 0 });
		const out = cells[0].filter((x) => x.trim()).map(para);
		// with no closer of the writer's own, one is added only when a heading follows the table; else the box ends by the usual rules
		if (headNext && !cells[0].some((x) => prims(x).some((y) => y.p?.tag === "end activity"))) out.push(para(c.closer_text));
		for (const x of cells.slice(1).flat()) if (x.trim()) out.push(para(x));
		if (b.comments && out[0]) out[0].comments = b.comments;
		run?.AddNote("info", "DocxExtractor", "an activity typed inside a layout cell read as the writer's activity box (tables.cell_activity_table).");
		return out;
	}

	/**
	 * A LAYOUT TABLE OF LESSON TEXT WITH A HOVER DEFINITION IN IT («[H3] Why data matters / [body] … [hovertrigger: …] ║
	 * [image]») is lesson text, not a widget: its lines become ordinary lines, the other cells' lines after them. Only a
	 * one-row table whose first line is a heading and whose only interactive tags are inline hover definitions.
	 * Data tables.hover_layout_table; env HOVERTABLE_OFF.
	 */
	static #hoverLayoutTable(b, brk, prims, run) {
		const c = DataService?.Data?.InputDocRules?.tables?.hover_layout_table;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "HOVERTABLE_OFF"])) return null;
		if ((c.exclude_code_prefixes ?? []).some((p) => String(run?.moduleCode ?? "").startsWith(p))) return null;
		if (b.rows.length !== 1 || b.rows[0].length < 2 || b.rows[0].length > (c.max_cells ?? 3)) return null;
		const cells = b.rows[0].map((x) => String(x ?? "").split(brk));
		const first = prims(cells[0][0])[0];
		if (!first || !new RegExp(c.heading_pattern, "i").test(String(first.p?.tag ?? ""))) return null;
		const hover = new RegExp(c.hover_pattern, "i");
		const all = cells.flat().flatMap((x) => prims(x));
		const inter = all.filter((x) => x.p?.directive === "INTERACTIVE");
		if (!inter.length || !inter.every((x) => hover.test(String(x.raw ?? "")))) return null;
		if (all.some((x) => x.p && (x.p.directive === "PAGE_BOUNDARY" || x.p.directive === "SECTION_MARKER" || x.p.tag === "activity"))) return null;
		const para = (text) => ({ kind: "para", text: text.trim(), links: (b.rowLinks?.[0] ?? []).filter((l) => l && l.text && text.includes(String(l.text))), wtPage: b.wtPage, list: "", listLevel: 0 });
		const out = cells.flat().filter((x) => x.trim()).map(para);
		if (b.comments && out[0]) out[0].comments = b.comments;
		run?.AddNote("info", "DocxExtractor", "a layout table of lesson text holding a hover definition read as lesson text (tables.hover_layout_table).");
		return out;
	}

	static PeelActivityLead(blocks, normaliser, run = null) {
		const cfg = DataService?.Data?.InputDocRules?.tables?.activity_lead_peel;
		if (!normaliser || !cfg || cfg.enabled === false) return blocks;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "ACTLEADPEEL_OFF"]) return blocks;
		if ((cfg.exclude_code_prefixes ?? []).some((p) => String(run?.moduleCode ?? "").startsWith(p))) return blocks;
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		const rules = DataService.Data.InputDocRules;
		const tm = rules?.table_markers ?? {};
		const brk = tm.in_cell_line_break ?? " / ";
		const prims = (s) => [...String(s ?? "").matchAll(RED)].map((m) => {
			let p = null; try { p = normaliser.Parse(m[1])?.primary ?? null; } catch { p = null; }
			return { raw: m[1], p };
		});
		const out = [];
		let n = 0;
		// the writer drew the activity as the table: when the next block opens with a heading, the activity ends with the table
		// (the writer's own closer is placed after it — end_before_heading)
		const headAt = (k) => {
			for (let j = k + 1; j < blocks.length; j++) {
				const x = blocks[j];
				if (!x || !String(x.text ?? "").trim()) continue;
				if (x.kind !== "para") return false;
				const p = prims(String(x.text).split("\n")[0])[0]?.p;
				return !!p && /^h[1-6]$/.test(String(p.tag ?? ""));
			}
			return false;
		};
		for (let bi = 0; bi < blocks.length; bi++) {
			const b = blocks[bi];
			if (!b || b.kind !== "table" || !Array.isArray(b.rows) || !Array.isArray(b.rows[0]) || !b.rows[0].length) { out.push(b); continue; }
			const cell = String(b.rows[0][0] ?? "");
			const segs = cell.split(brk);
			const jt = this.#journalActivityTable(b, segs, run, tm);
			if (jt) { out.push(...jt); continue; }
			const wt = this.#widgetActivityTable(b, segs, run, brk, tm, prims);
			if (wt) {
				// the cell's lines after its inner table belong to the same box: they stand before its close
				const closer = wt.pop();
				out.push(...wt);
				while (blocks[bi + 1]?._tableRest) out.push(blocks[++bi]);
				out.push(closer);
				continue;
			}
			const ct = this.#cellActivityTable(b, segs, run, brk, prims, headAt(bi));
			if (ct) { out.push(...ct); continue; }
			const ht = this.#hoverLayoutTable(b, brk, prims, run);
			if (ht) { out.push(...ht); continue; }
			const p0 = prims(segs[0]);
			const opener =p0.length && p0[0].p?.tag === "activity" && p0[0].p?.directive === "CONTAINER_OPEN"
				&& /^\s*\[?\s*activity\b/i.test(String(p0[0].raw ?? ""));
			if (!opener) { out.push(b); continue; }
			const w = segs.findIndex((s, i) => i > 0 && prims(s).some((x) => x.p?.directive === "INTERACTIVE"));
			const lead = w > 0 ? segs.slice(1, w) : [];
			const words = (s) => /\p{L}/u.test(String(s).replace(RED, " "));
			const boundary = segs.slice(0, Math.max(w, 1)).some((s) => prims(s).some((x) => x.p?.directive === "PAGE_BOUNDARY" || x.p?.directive === "SECTION_MARKER"));
			if (w < 2 || lead.length < (cfg.min_lead_lines ?? 1) || !lead.some(words) || boundary
				|| prims(segs[0]).some((x) => x.p?.directive === "INTERACTIVE")) { out.push(b); continue; }
			const paras0 = b.cellParas?.[0]?.[0];
			if (Array.isArray(paras0) && paras0.length !== segs.length) { out.push(b); continue; }
			const peeled = segs.slice(0, w), rest = segs.slice(w);
			const linksFor = (t) => (b.rowLinks?.[0] ?? []).filter((l) => l && l.text && String(t).includes(String(l.text)));
			for (const t of peeled) {
				if (!String(t).trim()) continue;
				out.push({ kind: "para", text: String(t).trim(), links: linksFor(t), wtPage: b.wtPage, list: "", listLevel: 0 });
			}
			const nb = { ...b, rows: b.rows.map((r) => r.slice()) };
			nb.rows[0][0] = rest.join(brk);
			nb.text = [tm.open, ...nb.rows.map((cells) => `${tm.row_prefix}${cells.join(tm.column_separator)}`), tm.close].join("\n");
			const cut = (side, f) => { if (!Array.isArray(b[side])) return; nb[side] = b[side].map((r) => (Array.isArray(r) ? r.slice() : r)); if (Array.isArray(nb[side][0])) nb[side][0][0] = f(nb[side][0][0]); };
			cut("cellParas", (x) => (Array.isArray(x) ? (x.slice(w).length > 1 ? x.slice(w) : null) : x));
			const restText = rest.join(brk);
			cut("cellNumbered", (x) => (Array.isArray(x) ? (x.filter((t) => restText.includes(t)).length ? x.filter((t) => restText.includes(t)) : null) : x));
			const prefix = peeled.join(brk) + brk;
			cut("cellMarks", (x) => (Array.isArray(x) ? x.filter((mk) => !mk || typeof mk.nth !== "number" || Utils.CountOccurrences(restText, mk.text) > 0)
				.map((mk) => (mk && typeof mk.nth === "number" ? { ...mk, nth: Math.max(0, mk.nth - Utils.CountOccurrences(prefix, mk.text)) } : mk)) : x));
			out.push(nb);
			if (cfg.end_before_heading !== false && headAt(bi))
				out.push({ kind: "para", text: cfg.closer_text ?? "\u{1f534}[RED TEXT] [End activity] [/RED TEXT]\u{1f534}", links: [], wtPage: b.wtPage, list: "", listLevel: 0 });
			n++;
		}
		if (n) run?.AddNote("info", "DocxExtractor", `${n} widget table${n === 1 ? "" : "s"} whose first cell opened with the activity and its own lines: those lines shown on the page ahead of the table (tables.activity_lead_peel).`);
		return out;
	};

	static DissolveBubbleLayoutTables(blocks, normaliser, run = null) {
		const cfg = DataService?.Data?.InputDocRules?.tables?.bubble_layout_dissolve;
		if (!normaliser || !cfg || cfg.enabled === false) return blocks;
		if (typeof process !== "undefined" && process.env && process.env.SBLAYOUT_OFF) return blocks;
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		const needTags = new Set(cfg.interactive_tags ?? ["speech bubble"]);
		const brk = DataService.Data.InputDocRules?.table_markers?.in_cell_line_break ?? " / ";
		/* The single-cell arm, independently reversible. */
		const scCfg = cfg.single_cell;
		const scOn = !!scCfg && scCfg.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.SBSINGLECELL_OFF)
			&& !(scCfg.exclude_code_prefixes ?? []).some((p) => String(run?.moduleCode ?? "").startsWith(p));
		const out = [];
		for (const b of blocks) {
			if (!b || b.kind !== "table" || !Array.isArray(b.rows)) { out.push(b); continue; }
			let hasAct = false, hasBubble = false, hasBoundary = false, hasPlainAct = false;
			for (const m of String(b.text ?? "").matchAll(RED)) {
				let p; try { p = normaliser.Parse(m[1]); } catch { continue; }
				const pr = p && p.primary;
				if (!pr) continue;
				if (pr.tag === "activity" && pr.directive === "CONTAINER_OPEN") {
					hasAct = true;
					/* Is it an EXPLICIT activity opener the writer typed ("[Activity 2A]"),
					 * or a widget request that merely ALIASES to one ("[interactive tool]
					 * quiz — tick box yes or no DEV: answers will vary")?  Only the first
					 * qualifies the single-cell arm — see scOpener below. */
					if (/^\s*\[?\s*activity\b/i.test(String(m[1] ?? ""))) hasPlainAct = true;
				}
				else if (pr.directive === "INTERACTIVE" && needTags.has(pr.tag)) hasBubble = true;
				else if (pr.directive === "PAGE_BOUNDARY" || pr.directive === "SECTION_MARKER") hasBoundary = true;
			}
			/* THE SINGLE-CELL ARM. `scOpener` is its fence: HPFUN903's one-cell table has
			 * no explicit opener at all — what makes it "an activity" is the WIDGET
			 * REQUEST "[interactive tool] quiz — tick box yes or no DEV: answers will
			 * vary", which aliases to the activity tag. Dissolving that would hand a
			 * widget spec to the body path, (a) dropping the writer's "DEV:" instruction
			 * from the page and (b) promoting the first bullet to the box's <h3> (the
			 * gold never ships bullet headings). Requiring a bracket the writer opened
			 * with the word "activity" separates that case from ENGI400's "[Activity 2A]"
			 * and TEDC402's "Activity] 1D" cleanly and for a structural reason, not a
			 * per-module one. */
			const scOpener = scCfg?.require_explicit_activity_opener === false || hasPlainAct;
			// …and the same one-row table whose second cell holds only the writer's picture tag (the activity's icon): the activity's
			// own cell is the box (single_cell.image_cell; env SCIMGCELL_OFF)
			const icCfg = scCfg?.image_cell;
			const imgCellOnly = !!icCfg && icCfg.enabled !== false && b.rows.length === 1 && (b.rows[0]?.length ?? 0) === 2
				&& !(typeof process !== "undefined" && process.env && process.env[icCfg.env ?? "SCIMGCELL_OFF"])
				&& /\[\s*image\b/i.test(String(b.rows[0][1] ?? ""))
				&& !/\p{L}/u.test(String(b.rows[0][1] ?? "").replace(RED, " "));
			const singleCell = scOn && scOpener
				&& ((b.rows.length === 1 && (b.rows[0]?.length ?? 0) === 1) || imgCellOnly);
			if (!hasAct || hasBoundary || !(hasBubble || singleCell)) { out.push(b); continue; }
			let made = 0;
			for (let r = 0; r < b.rows.length; r++) {
				for (const cell of (b.rows[r] ?? [])) {
					const text = String(cell ?? "").split(brk).join("\n").trim();
					if (!text) continue;
					out.push({
						kind: "para", text,
						links: (b.rowLinks?.[r] ?? b.links ?? []).slice(),
						wtPage: b.wtPage, list: "", listLevel: 0,
					});
					made++;
				}
			}
			run?.AddNote("info", "DocxExtractor", hasBubble
				? `Page-layout table dissolved into ${made} stacked blocks (an [Activity] and a [speech bubble] shared one table — the finished page stacks them).`
				: `Single-cell page-layout table dissolved into ${made} stacked blocks (a one-cell table holding an [Activity] is a box the writer drew, not widget data).`);
		}
		return out;
	};

	/**
	 * AN ACTIVITY THAT ASKS FOR A HINT SLIDER IN ITS TAG'S NOTE («[Activity] 2E (click to reveal / hint slider)»), its steps typed as
	 * a numbered line then a red «click 🡪» line (a cell the layout-table step stacked into one block of lines): the run of pairs
	 * becomes the writer's reveal-bullet slider form — a [hint sliders] tag, then «• front reveals 🡪 back» a step — which the slider
	 * builder reads. Data tables.note_slider_cell; env HSLNOTECELL_OFF.
	 */
	static NoteSliderSteps(blocks, normaliser, run = null) {
		const c = DataService?.Data?.InputDocRules?.tables?.note_slider_cell;
		if (!normaliser || !c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "HSLNOTECELL_OFF"])) return blocks;
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		const prims = (t) => [...String(t ?? "").matchAll(RED)].map((m) => { let p = null; try { p = normaliser.Parse(m[1])?.primary ?? null; } catch { p = null; } return { raw: m[1], p }; });
		const noteRe = new RegExp(c.note_pattern, "iu"), stepRe = new RegExp(c.step_pattern, "u"), arrowRe = new RegExp(c.arrow_line_pattern, "iu");
		let n = 0;
		const out = blocks.flatMap((b) => {
			if (!b || b.kind !== "para" || !String(b.text ?? "").includes("\n")) return [b];
			const lines = String(b.text).split("\n");
			const p0 = prims(lines[0]);
			if (!p0.length || p0[0].p?.tag !== "activity" || !noteRe.test(lines.slice(0, 2).join(" ").replace(RED, " $1 "))) return [b];
			const i0 = lines.findIndex((x, i) => stepRe.test(x) && arrowRe.test(lines[i + 1] ?? ""));
			if (i0 < 1) return [b];
			const rows = [];
			let i = i0;
			for (; i + 1 < lines.length && stepRe.test(lines[i]) && arrowRe.test(lines[i + 1]); i += 2)
				rows.push(String(c.row_form).replace("{front}", `${rows.length + 1}. ${stepRe.exec(lines[i])[1].trim()}`).replace("{back}", arrowRe.exec(lines[i + 1])[1].trim()));
			if (rows.length < (c.min_rows ?? 2)) return [b];
			n += rows.length;
			// the note asking for the slider is actioned: it leaves the activity line (split by its «/» across the first two lines, its
			// second half would be read as a slider tag of its own)
			const open = /\u{1f534}\[RED TEXT\](?:(?!\[\/RED TEXT\])[\s\S])*$/u;
			const head = open.test(lines[0]) && i0 > 1 ? [lines[0].replace(open, "").trimEnd(), ...lines.slice(2, i0)]
				: [lines[0].replace(RED, (m, t) => (noteRe.test(t) ? "" : m)).trimEnd(), ...lines.slice(1, i0)];
			// one paragraph a line from the slider on: the builder reads one row a line
			const one = (t) => ({ ...b, text: t, comments: undefined });
			return [{ ...b, text: head.join("\n") }, ...[c.opener_text, ...rows, ...(c.closer_text ? [c.closer_text] : [])].map(one), ...(lines.slice(i).join("\n").trim() ? [one(lines.slice(i).join("\n"))] : [])];
		});
		if (n) run?.AddNote("info", "DocxExtractor", `an activity asking for a hint slider in its tag's note: ${n} numbered steps read as slider rows (tables.note_slider_cell).`);
		return out;
	}

	/**
	 * REPAIRS A TAG THAT IS MISSING ITS OPENING SQUARE BRACKET.
	 *
	 * WHAT PROBLEM THIS SOLVES:
	 * A writer will sometimes forget to colour the opening "[" of a tag red,
	 * so what should have been a red span reading "[H2] Know:" instead
	 * arrives as "H2] Know:" (missing the "["). TagNormaliser.Parse already
	 * tolerates this for CLASSIFICATION purposes — it can still work out
	 * that "H2] Know:" MEANS the [H2] tag — but roughly ten OTHER places in
	 * the pipeline (RenderText, the overview-menu splitter, the black-tag
	 * stripper, InteractiveScanner…) read the raw bracket characters
	 * directly and don't know that trick. They would see a stray "H2]" with no
	 * matching "[" and leak it into the page as literal text (a "Know" heading
	 * can disappear entirely and the literal text "<h5>H2]</h5>" show up in the
	 * HTML instead).
	 *
	 * HOW IT WORKS:
	 * For every red ("content") span, look at the text right before its
	 * first "]". If that text is a single word/phrase that resolves to a
	 * KNOWN tag by a clean, WHOLE match — not a tag word that just happens
	 * to appear buried inside an ordinary sentence, see clean_hows below —
	 * insert the missing "[" at the start of that word. Every downstream
	 * reader then sees a normal, complete "[H2]" tag. The original
	 * letter-casing is preserved, because RenderText needs it to show
	 * headings/titles with correct capitalisation.
	 *
	 * WHAT THIS DOES NOT TOUCH:
	 * A tag that is missing its CLOSING bracket instead (e.g. "[hover
	 * trigger: some text" with no "]" at the end) is deliberately left
	 * alone — TagNormaliser.Parse and RenderText already have their own
	 * tolerant handling for that shape (the split-bracket infoTrigger form).
	 *
	 * DATA DRIVEN: which match types count as "clean enough to repair"
	 * lives in Input_Doc_Rules.json under
	 * red_runs.repair_missing_bracket.clean_hows (e.g. "exact",
	 * "denumbered", "denumbered_head" — NOT "embedded", which means the tag
	 * word was found buried inside ordinary prose rather than leading the
	 * phrase).
	 *
	 * @param {Object[]} blocks - content blocks (block.text carries the red markers)
	 * @param {TagNormaliser|null} normaliser - resolves the token (required)
	 * @param {ConversionRun|null} run - surfacing hook (currently unused)
	 * @returns {Object[]} the same array, with block.text repaired in place
	 */
	static RepairContentTags(blocks, normaliser, run = null) {
		const cfg = DataService?.Data?.InputDocRules?.red_runs?.repair_missing_bracket;
		if (!normaliser || !cfg || cfg.enabled === false) return blocks;
		if (typeof process !== "undefined" && process.env && process.env.BRACKETFIX_OFF) return blocks;
		const cleanHows = new Set(cfg.clean_hows ?? ["exact", "denumbered", "denumbered_head"]);
		const excludeTags = new Set(cfg.exclude_tags ?? []);
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		// the same repair inside a table cell (red_runs.repair_missing_bracket.table_cells; env BRACKETFIXCELL_OFF)
		const tc = cfg.table_cells;
		const cellsOn = !!tc && tc.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[tc.env || "BRACKETFIXCELL_OFF"]);
		const fix = (s) => String(s).replace(RED, (whole, inner) => {
			const fixed = this.#repairLeadingBracket(inner, normaliser, cleanHows, excludeTags);
			return fixed === null ? whole : "\u{1f534}[RED TEXT]" + fixed + "[/RED TEXT]\u{1f534}";
		});
		// A RED LABEL TYPED IN FRONT OF A HEADING TAG IN THE SAME RED RUN («(journal) [H3]») is the writer's own marker, never
		// the heading's words: it leaves the run as a red span of its own before the tag (red_runs.label_before_heading_tag;
		// env HEADLABEL_OFF).
		this.#splitHeadingLabels(blocks, cfg.label_before_heading_tag);
		// a position word typed after a heading tag («[H5] under image Zeus») is the designer's note, not the heading (red_runs.position_after_heading_tag; env HEADPOSITION_OFF)
		this.#splitHeadingPositions(blocks, cfg.position_after_heading_tag);
		this.#splitBoxWords(blocks, cfg.box_words_in_tag);
		this.#rolloverBeforeTerm(blocks, cfg.rollover_before_term);
		this.#splitLessonTagNote(blocks, cfg.lesson_tag_note);
		this.#dropBulletBodyTag(blocks, cfg.cell_bullet_body_tag);
		this.#alertActivityTag(blocks, cfg.alert_activity_tag, cfg.alert_activity_span);
		this.#emptyAlertTakesBody(blocks, cfg.empty_alert_takes_body);
		this.#braceClosedTag(blocks, cfg.brace_closed_tag);
		this.#closeBoxEnds(blocks, cfg.close_box_ends);
		this.#pastedDevNotes(blocks, cfg.pasted_developer_notes);
		this.#typedColourLabel(blocks, cfg.typed_colour_label);
		this.#quizTagAfterTitle(blocks, cfg.quiz_tag_after_title);
		this.#markerWordDefinition(blocks, cfg.hover_marker_word_definition);
		this.#linkEchoTag(blocks, cfg.link_echo_tag);
		this.#redButtonName(blocks, cfg.red_button_name);
		this.#linkStandardTitle(blocks, cfg.standard_title_link);
		this.#closeAnswerNote(blocks, cfg.unclosed_answer_note);
		for (const b of blocks) {
			if (b.kind === "table" && cellsOn) {
				if (Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map((c) => (typeof c === "string" && c.indexOf("]") >= 0 ? fix(c) : c)) : r));
				if (typeof b.text === "string" && b.text.indexOf("]") >= 0) b.text = fix(b.text);
				continue;
			}
			if (b.kind === "para" && b.text) b.text = this.#bracketlessRequest(b.text, normaliser, cfg.bracketless_request);
			if (b.kind !== "para" || !b.text || b.text.indexOf("]") < 0) continue;
			b.text = b.text.replace(RED, (whole, inner) => {
				const fixed = this.#repairLeadingBracket(inner, normaliser, cleanHows, excludeTags);
				return fixed === null ? whole : "\u{1f534}[RED TEXT]" + fixed + "[/RED TEXT]\u{1f534}";
			});
		}
		return blocks;
	};

	/** A BARE ALERT TAG LINE OPENS THE BOX THE NEXT LINE FILLS: «[Alert box right hand side]» alone, then «[body] Remember
	 *  …», is one box (otherwise it shipped empty with its words below it); «[alert box text] …» is the same tag, its «text»
	 *  word spent. Data red_runs.repair_missing_bracket.empty_alert_takes_body; env EMPTYALERT_OFF. */
	static #emptyAlertTakesBody(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "EMPTYALERT_OFF"])) return;
		const O = "\\u{1f534}\\[RED TEXT\\]", X = "\\[\\/RED TEXT\\]\\u{1f534}";
		const bare = new RegExp("^\\s*" + O + "\\s*(\\[\\s*(?:" + c.tag_pattern + ")\\s*\\])\\s*" + X + "\\s*$", "iu");
		const body = new RegExp("^\\s*" + O + "\\s*\\[\\s*body(?:\\s+text)?\\s*\\]\\s*" + X + "\\s*(?=\\S)", "iu");
		const textWord = new RegExp("(" + O + "\\s*\\[\\s*alert\\s+box)\\s+text(\\s*\\])", "giu");
		for (const b of blocks) {
			if (b.kind === "para" && typeof b.text === "string") b.text = b.text.replace(textWord, "$1$2");
		}
		for (let i = 0; i + 1 < blocks.length; i++) {
			const a = blocks[i];
			if (a.kind !== "para" || !bare.test(String(a.text ?? ""))) continue;
			let k = i + 1;
			while (k < blocks.length && blocks[k].kind === "para" && !String(blocks[k].text ?? "").trim()) k++;
			const n = blocks[k];
			if (!n || n.kind !== "para" || !body.test(String(n.text ?? ""))) continue;
			a.text = a.text.replace(/\s*$/, " ") + String(n.text).replace(body, "");
			if (n.links) a.links = [...(a.links ?? []), ...n.links];
			blocks.splice(i + 1, k - i);
		}
	}

	/** «[Alert activity]» IS AN ALERT BOX, not a new activity (the BLL and PWY writers' reminder box beside or inside an
	 *  activity): the tag, even split across red runs, is rewritten as «[Alert]». Data
	 *  red_runs.repair_missing_bracket.alert_activity_tag; env ALERTACTTAG_OFF. */
	static #alertActivityTag(blocks, c, sp) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "ALERTACTTAG_OFF"])) return;
		const spanOn = !!sp && sp.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[sp.env ?? "ALERTACTSPAN_OFF"]);
		if (spanOn) this.#alertActivitySpan(blocks, sp);
		const join = "(?:\\s*\\[\\/RED TEXT\\]\\u{1f534}\\u{1f534}\\[RED TEXT\\])?\\s*";
		const re = new RegExp("(\\u{1f534}\\[RED TEXT\\]\\s*)\\[\\s*alert" + join + "activity" + join + "\\]", "giu");
		// paragraphs only: a table cell's tag stays as the writer typed it (a widget's hand-off page shows the cell's own words)
		for (const b of blocks) {
			if (b.kind !== "para" || typeof b.text !== "string" || !/\[\s*alert/i.test(b.text)) continue;
			const was = b.text;
			b.text = b.text.replace(re, "$1[Alert] ");
			if (spanOn && b.text !== was) b._alertActivity = true;
		}
	}

	/** A TITLED «[Alert activity]» HOLDS ITS BODY AND STAYS IN THE ACTIVITY: «[Alert activity] <short title>» followed by
	 *  «[body] …» is one box (title and body), closed by the writer's own «[Alert activity ends]» or, with none, after that
	 *  one body paragraph; the open activity runs on past it. Data red_runs.repair_missing_bracket.alert_activity_span;
	 *  env ALERTACTSPAN_OFF. */
	static #alertActivitySpan(blocks, c) {
		const O = "\\u{1f534}\\[RED TEXT\\]\\s*", X = "\\s*\\[\\/RED TEXT\\]\\u{1f534}";
		const join = "(?:\\s*\\[\\/RED TEXT\\]\\u{1f534}\\u{1f534}\\[RED TEXT\\])?\\s*";
		const opener = new RegExp("^\\s*" + O + "\\[\\s*alert" + join + "activity" + join + "\\]" + X + "(.*)$", "iu");
		const closer = new RegExp("^\\s*" + O + "\\[\\s*(?:alert\\s+activity\\s+ends?|end\\s+(?:of\\s+)?alert\\s+activity)\\s*\\]" + X + "\\s*$", "iu");
		const body = new RegExp("^\\s*" + O + "\\[\\s*body(?:\\s+text)?\\s*\\]" + X, "iu");
		const END = "\u{1f534}[RED TEXT] [End alert] [/RED TEXT]\u{1f534}";
		const next = (j) => { let k = j + 1; while (k < blocks.length && blocks[k].kind === "para" && !String(blocks[k].text ?? "").trim()) k++; return k; };
		for (let i = 0; i < blocks.length; i++) {
			const a = blocks[i];
			if (a.kind !== "para") continue;
			const m = opener.exec(String(a.text ?? ""));
			if (!m) continue;
			const title = m[1].replace(/\*/g, "").trim();
			if (!title || title.includes("\u{1f534}") || /[.?!]$/.test(title) || title.split(/\s+/).length > (c.title_max_words ?? 8)) continue;
			const j = next(i), b = blocks[j];
			if (!b || b.kind !== "para" || !body.test(String(b.text ?? ""))) continue;
			const k = next(j), e = blocks[k];
			if (e && e.kind === "para" && closer.test(String(e.text ?? ""))) e.text = END;
			else blocks.splice(j + 1, 0, { kind: "para", text: END });
		}
	}

	/** A QUIZ TAG TYPED ABOVE ITS OWN TITLE («[Multi choice quiz] / [H3] Quiz time / [Body] Read … / 1. …») is moved down to
	 *  just before the numbered questions, so the quiz holds them and the title stays on the page. Data
	 *  red_runs.repair_missing_bracket.quiz_tag_after_title; env QUIZTAGHEAD_OFF. */
	static #quizTagAfterTitle(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "QUIZTAGHEAD_OFF"])) return;
		const plain = (b) => String(b?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\*+/g, "").trim();
		const quiz = new RegExp(c.tag_pattern, "i"), head = new RegExp(c.heading_pattern, "i"), body = new RegExp(c.body_pattern, "i"), num = new RegExp(c.question_pattern);
		for (let i = 0; i < blocks.length; i++) {
			if (blocks[i].kind !== "para" || !quiz.test(plain(blocks[i]))) continue;
			const rest = [];
			for (let k = i + 1; k < blocks.length && rest.length < (c.max_lines ?? 6); k++) {
				if (blocks[k].kind !== "para") break;
				if (!plain(blocks[k])) continue;
				rest.push(k);
				if (num.test(plain(blocks[k]))) break;
			}
			if (rest.length < 2 || !head.test(plain(blocks[rest[0]])) || !num.test(plain(blocks[rest[rest.length - 1]]))) continue;
			if (!rest.slice(1, -1).every((k) => body.test(plain(blocks[k])) || !/^\[/.test(plain(blocks[k])))) continue;
			const [tag] = blocks.splice(i, 1);
			blocks.splice(rest[rest.length - 1] - 1, 0, tag);
			i = rest[rest.length - 1];
		}
	}

	/** A COLOUR LABEL TYPED IN BLACK («***similar*** ="blue-text"») says how a word should look, and is never printed. Where
	 *  it closes a heading tag typed in the middle of a sentence, the word stays inside its sentence, bold. A developer's
	 *  aside in a title («(like the one in module MX0521)») becomes the writer's note. Data
	 *  red_runs.repair_missing_bracket.typed_colour_label; env INKLABEL_OFF. */
	static #typedColourLabel(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "INKLABEL_OFF"])) return;
		const inline = new RegExp(c.mid_sentence_pattern, "giu"), label = new RegExp(c.label_pattern, "giu"), aside = new RegExp(c.aside_pattern, "giu");
		const typo = new RegExp(c.mistyped_heading_pattern, "iu");
		const fix = (s) => (typeof s !== "string" || !/-text|text"|like the one in|\[\s*h[1-6]\s*\}/i.test(s) ? s : s
			// a heading tag closed with the wrong bracket («[H2}»), typed in black, is the heading tag the writer meant
			.replace(typo, (w, tag, words) => `\u{1f534}[RED TEXT] [${tag}] [/RED TEXT]\u{1f534}**${words}**`)
			.replace(inline, "$1 **$2**")
			.replace(label, "")
			.replace(aside, (w, a) => `\u{1f534}[RED TEXT] ${a} [/RED TEXT]\u{1f534}`));
		for (const b of blocks) {
			if (typeof b.text === "string") b.text = fix(b.text);
			if (b.kind === "table" && Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(fix) : r));
		}
	}

	/** A DEVELOPER'S NOTE TYPED IN BLACK («<p style="color: red;">RED FLAG: …» pasted from another tool, or «[link audio]
	 *  add a link to …») is read as the writer's red text, so it never prints as lesson text. Each data pattern captures
	 *  the note; its HTML codes are taken out. Data red_runs.repair_missing_bracket.pasted_developer_notes; env
	 *  PASTEDNOTE_OFF. */
	static #pastedDevNotes(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "PASTEDNOTE_OFF"])) return;
		const res = (c.patterns ?? []).map((p) => new RegExp(p, "giu"));
		const clean = (s) => s.replace(/<[^>]*>/g, " ").replace(/&[a-z]+;/gi, " ").replace(/[\[\]]/g, " ").replace(/\s+/g, " ").trim();
		const fix = (s) => (typeof s !== "string" ? s : res.reduce((t, re) => t.replace(re, (w, note) => `\u{1f534}[RED TEXT] ${clean(note)} [/RED TEXT]\u{1f534}`), s));
		for (const b of blocks) {
			if (typeof b.text === "string") b.text = fix(b.text);
			if (b.kind === "table" && Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(fix) : r));
		}
	}

	/** A RED TAG CLOSED WITH THE WRONG BRACKET («[Button} Go to journal.») is the tag the writer meant. Data
	 *  red_runs.repair_missing_bracket.brace_closed_tag; env BRACETAG_OFF. */
	static #braceClosedTag(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "BRACETAG_OFF"])) return;
		const re = new RegExp(c.pattern, "giu"), fix = (s) => (typeof s === "string" ? s.replace(re, "$1[$2]") : s);
		for (const b of blocks) {
			if (typeof b.text === "string") b.text = fix(b.text);
			if (b.kind === "table" && Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(fix) : r));
		}
	}

	/** «[close alert box]» CLOSES THE BOX the writer opened above it: read as «[end alert]», so everything between the box's
	 *  tag and it is the box's content. Only where such an opener stands within max_blocks before it. Data
	 *  red_runs.repair_missing_bracket.close_box_ends; env CLOSEBOXEND_OFF. */
	static #closeBoxEnds(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "CLOSEBOXEND_OFF"])) return;
		const close = new RegExp("(\\u{1f534}\\[RED TEXT\\]\\s*)\\[\\s*close\\s+(?:the\\s+)?(?:" + c.kinds + ")\\s*(?:box)?\\s*\\](\\s*\\[\\/RED TEXT\\]\\u{1f534})", "iu");
		const opener = new RegExp("\\u{1f534}\\[RED TEXT\\][^\\u{1f534}]*\\[\\s*(?:" + c.opener_kinds + ")", "iu");
		for (let i = 0; i < blocks.length; i++) {
			const b = blocks[i];
			if (b.kind !== "para" || typeof b.text !== "string" || !close.test(b.text)) continue;
			let open = false;
			const inside = [];   // the lines between the box's tag and its close
			for (let k = i - 1; k >= 0 && k >= i - (c.max_blocks ?? 25); k--) {
				if (blocks[k].kind === "para") inside.push(k);
				const t = String(blocks[k].text ?? "");
				if (blocks[k].kind === "para" && close.test(t)) break;
				if (blocks[k].kind === "para" && opener.test(t)) {
					open = true;
					// a picture request inside the box («[insert … avatar inside the alert box]») is a note, not a second box
					if (c.inner_request) {
						const req = new RegExp(c.inner_request, "giu");
						for (const q of inside) if (q !== k) blocks[q].text = String(blocks[q].text ?? "").replace(req, "$1$2$3");
					}
					// the writer's «[alert box solid]» keeps its solid style
					if (c.solid_opener) blocks[k].text = blocks[k].text.replace(new RegExp(c.solid_opener, "iu"), c.solid_tag);
					break;
				}
			}
			if (open) b.text = b.text.replace(close, "$1[end alert]$2");
		}
	}

	/** A [body] TAG TYPED AFTER A BULLET INSIDE A TABLE CELL («• 🔴[Body]🔴 understand how prefixes …») names the bullet's
	 *  text, which the list already is: it leaves the cell, so it never prints in the list item. Data
	 *  red_runs.repair_missing_bracket.cell_bullet_body_tag; env BULLETBODYTAG_OFF. */
	static #dropBulletBodyTag(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "BULLETBODYTAG_OFF"])) return;
		const re = new RegExp("([•●▪‣◦]\\s*)\\u{1f534}\\[RED TEXT\\]\\s*\\[\\s*body(?:\\s+text)?\\s*\\]\\s*\\[\\/RED TEXT\\]\\u{1f534}\\s*", "giu");
		for (const b of blocks) {
			if (b.kind !== "table" || !Array.isArray(b.rows)) continue;
			b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map((s) => (typeof s === "string" ? s.replace(re, "$1") : s)) : r));
		}
	}

	/** A NOTE TYPED WHERE THE LESSON TITLE GOES («🔴[LESSON] (No LI and SC for this, it is just a landing page)🔴») is the
	 *  writer's note, never the page title: it leaves the lesson tag as a red span of its own. Data
	 *  red_runs.repair_missing_bracket.lesson_tag_note; env LESSONTAGNOTE_OFF. */
	static #splitLessonTagNote(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "LESSONTAGNOTE_OFF"])) return;
		const re = new RegExp("(\\u{1f534}\\[RED TEXT\\]\\s*\\[\\s*lesson\\s*\\d*\\s*\\]\\s*\\d*\\s*)(\\((?:" + c.note_pattern + ")[^()]*\\))\\s*(\\[\\/RED TEXT\\]\\u{1f534})", "giu");
		const fix = (s) => (typeof s === "string" ? s.replace(re, (w, head, note, close) => `${head}${close}\u{1f534}[RED TEXT] ${note} ${close}`) : s);
		for (const b of blocks) {
			if (typeof b.text === "string") b.text = fix(b.text);
			if (b.kind === "table" && Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(fix) : r));
		}
	}

	/** A ROLLOVER TAG TYPED BEFORE ITS TERM («🔴[Rollover definition]🔴 materials 🔴[🔴Materials are …🔴]🔴», or the term with
	 *  its definition in black brackets) is rewritten as the term followed by the rollover tag holding the definition — the
	 *  form every reader knows. Data red_runs.repair_missing_bracket.rollover_before_term; env ROLLOVERLEAD_OFF. */
	static #rolloverBeforeTerm(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "ROLLOVERLEAD_OFF"])) return;
		const O = "\\u{1f534}\\[RED TEXT\\]", X = "\\[\\/RED TEXT\\]\\u{1f534}";
		const lead = O + "\\s*\\[\\s*roll\\s*-?\\s*over\\s+definition\\s*\\]\\s*" + X + "\\s*";
		const three = new RegExp(lead + "([^\\u{1f534}\\[\\]()]{2,60}?)\\s*" + O + "\\s*\\[\\s*" + X + "([^\\u{1f534}\\[\\]]{5,240}?)\\s*" + O + "\\s*\\]\\s*" + X, "giu");
		const paren = new RegExp(lead + "([^\\u{1f534}\\[\\]()]{2,60}?)\\s*\\(([^()\\u{1f534}\\[\\]]{5,240})\\)", "giu");
		const out = (term, def) => `${term.trim()}\u{1f534}[RED TEXT] [rollover definition: ${def.trim()}] [/RED TEXT]\u{1f534} `;
		const fix = (s) => (typeof s === "string" && /roll\s*-?\s*over/i.test(s)
			? s.replace(three, (w, t, d) => out(t, d)).replace(paren, (w, t, d) => out(t, d)) : s);
		for (const b of blocks) {
			if (typeof b.text === "string") b.text = fix(b.text);
			if (b.kind === "table" && Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(fix) : r));
		}
	}

	/** A box's own sentence typed in red inside its tag's run («[Alert box] If you can only do some …») leaves the red run as
	 *  the box's black text. Data red_runs.repair_missing_bracket.box_words_in_tag; env BOXREDWORDS_OFF. */
	static #splitBoxWords(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "BOXREDWORDS_OFF"])) return;
		const re = new RegExp("(\\u{1f534}\\[RED TEXT\\])(\\s*\\[\\s*(?:" + c.tag_pattern + ")\\s*\\])\\s*((?:" + c.words_pattern + ")[^\\[\\]]*?)\\s*(\\[\\/RED TEXT\\]\\u{1f534})", "giu");
		const fix = (s) => (typeof s === "string" ? s.replace(re, (w, open, tag, words, close) => `${open}${tag} ${close}${words}`) : s);
		for (const b of blocks) {
			if (typeof b.text === "string") b.text = fix(b.text);
			if (b.kind === "table" && Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(fix) : r));
		}
	}

	/** Moves a position phrase typed right after a heading tag, in its red run, out into a red span of its own before the tag. */
	static #splitHeadingPositions(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "HEADPOSITION_OFF"])) return;
		const re = new RegExp("(\\u{1f534}\\[RED TEXT\\])\\s*(\\[\\s*h[1-6]\\s*\\])\\s*(" + c.phrase_pattern + ")\\s+(?=\\S)", "giu");
		const fix = (s) => (typeof s === "string" ? s.replace(re, (w, open, tag, phrase) => `${open} ${phrase} [/RED TEXT]\u{1f534}${open} ${tag} `) : s);
		for (const b of blocks) {
			if (typeof b.text === "string") b.text = fix(b.text);
			if (b.kind === "table" && Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(fix) : r));
		}
	}

	/** Moves a bracketed-in-parentheses label out of a red run that goes on into a heading tag (see RepairContentTags). */
	static #splitHeadingLabels(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "HEADLABEL_OFF"])) return;
		const re = new RegExp("(\\u{1f534}\\[RED TEXT\\])(\\s*)(" + c.label_pattern + ")(\\s*)(?=\\[\\s*h[1-6]\\s*\\])", "giu");
		const fix = (s) => (typeof s === "string" && s.indexOf("(") >= 0
			? s.replace(re, (w, open, lead, label) => `${open} ${label} [/RED TEXT]\u{1f534}${open} `) : s);
		for (const b of blocks) {
			if (typeof b.text === "string") b.text = fix(b.text);
			if (b.kind === "table" && Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(fix) : r));
		}
	}

	/**
	 * A WIDGET REQUEST TYPED WITH NO BRACKETS AT ALL. A writer may type the request in red but forget both brackets — «Embed
	 * interactive true/False quiz» (GEO1005 3.0), «Insert video» —, so no reader sees a tag: the request ships as a red note and
	 * the widget's own lines (a true/false quiz's questions and their answer letters) print as page text. A paragraph that OPENS
	 * with a red span holding no bracket, of at most max_words words, which reads as a request of one of the listed directives,
	 * gets its brackets back; every reader then sees the writer's tag.
	 * Data: Input_Doc_Rules.red_runs.repair_missing_bracket.bracketless_request. Env: BRACKETLESSREQ_OFF or BRACKETLESSVERB_OFF.
	 * @param {string} text - a paragraph's text (red markers included)
	 * @param {TagNormaliser} normaliser
	 * @param {Object|undefined} c - the bracketless_request block
	 * @returns {string} the text, its opening span bracketed when the rule applies
	 */
	static #linkEchoTag(blocks, c) {
		// a red «[URL: x]» that only repeats a hyperlink the same paragraph already carries on its words, with the sentence
		// going on, is dropped so the sentence stays whole (env URLECHO_OFF)
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "URLECHO_OFF"])) return;
		const re = new RegExp(c.tag_pattern, "giu");
		const key = (u) => String(u ?? "").trim().replace(/\/+$/, "").toLowerCase();
		for (const b of blocks) {
			if (b.kind !== "para" || typeof b.text !== "string" || !(b.links ?? []).length) continue;
			const urls = new Set((b.links ?? []).map((l) => key(l?.target ?? l)));
			b.text = b.text.replace(re, (m, url, offset, whole) => (urls.has(key(url)) && whole.slice(0, offset).trim() && whole.slice(offset + m.length).trim() ? " " : m));
		}
		// a red «[external link]» with no address straight after the linked words, the sentence going on in plain words: dropped
		// (link_echo_tag.bare_tag; env LINKTAGECHO_OFF)
		const bt = c.bare_tag;
		if (!bt || bt.enabled === false || (typeof process !== "undefined" && process.env && process.env[bt.env ?? "LINKTAGECHO_OFF"])) return;
		const bre = new RegExp(bt.tag_pattern, "giu"), minAfter = Number(bt.min_words_after ?? 3);
		for (const b of blocks) {
			if (b.kind !== "para" || typeof b.text !== "string" || !(b.links ?? []).length) continue;
			const texts = (b.links ?? []).map((l) => String(l?.text ?? "").trim()).filter(Boolean);
			b.text = b.text.replace(bre, (m, offset, whole) => {
				const before = whole.slice(0, offset).replace(/\s+$/, ""), after = whole.slice(offset + m.length);
				if (!texts.some((t) => before.endsWith(t))) return m;
				if (/https?:|www\.|\u{1f534}/iu.test(after) || after.trim().split(/\s+/).filter(Boolean).length < minAfter) return m;
				return " ";
			});
		}
	};

	/** AN ANSWER NOTE TYPED WITH ITS BRACKET LEFT OPEN IS STILL THE WRITER'S NOTE. A writer types «[Correct order: Ko tōku matua ia.» in red
	 *  and closes the bracket in the next run or not at all (TRR304 lesson 3); read as text, the answer printed in the learner's lines. A red
	 *  span that opens with the pattern and holds no «]» gets its closing bracket, so the line leaves the lesson text as a note.
	 *  Data red_runs.repair_missing_bracket.unclosed_answer_note; env UNCLOSEDANS_OFF. */
	static #closeAnswerNote(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "UNCLOSEDANS_OFF"])) return;
		const open = new RegExp(c.pattern, "iu");
		const RED = /\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/gu;
		const fix = (s) => (typeof s !== "string" ? s : s.replace(RED, (whole, inner) => (open.test(inner) && inner.indexOf("]") < 0
			? "\u{1f534}[RED TEXT]" + inner.replace(/\s*$/, "") + "] [/RED TEXT]\u{1f534}" : whole)));
		for (const b of blocks) {
			if (typeof b.text === "string") b.text = fix(b.text);
			if (Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(fix) : r));
		}
	};

	/** A STANDARD'S TITLE IS LINKED TO THE ADDRESS THE WRITER TYPED IN RED BESIDE ITS NUMBER. The standards block types «28088 [pdf link]
	 *  [URL: https://www.nzqa.govt.nz/…standardNumber=28088] (Version 3)» and, on the next line, the standard's title in bold or italics;
	 *  the published page links that title to the red address (CEDO502, CEDO501, CEDT501). The title's emphasised words get the address as
	 *  their link. Data red_runs.repair_missing_bracket.standard_title_link; env STDTITLELINK_OFF. */
	static #linkStandardTitle(blocks, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "STDTITLELINK_OFF"])) return;
		const urlRe = new RegExp(c.url_pattern, "i");
		for (let i = 0; i < blocks.length; i++) {
			const b = blocks[i];
			if (b.kind !== "para" || typeof b.text !== "string") continue;
			const m = urlRe.exec(b.text);
			if (!m) continue;
			let j = i + 1;
			while (j < blocks.length && blocks[j].kind === "para" && !String(blocks[j].text ?? "").trim()) j++;
			const nb = blocks[j];
			if (!nb || nb.kind !== "para" || typeof nb.text !== "string" || nb.text.indexOf("[LINK:") >= 0) continue;
			const tm = /^(\s*)(\*{1,2}|__)([^*_\n]{4,200}?)\2/.exec(nb.text);
			if (!tm) continue;
			nb.links = [...(nb.links ?? []), { text: tm[3].trim(), target: m[1] }];
		}
	};

	static #redButtonName(blocks, c) {
		// a button's name typed in red brackets inside a sentence («Click on the (Go to journal) button») is the sentence's
		// own words (env REDBTNWORDS_OFF)
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "REDBTNWORDS_OFF"])) return;
		const re = new RegExp(c.pattern, "gu");
		const fix = (s) => (typeof s === "string" ? s.replace(re, "$1 ") : s);
		for (const b of blocks) {
			if (typeof b.text === "string") b.text = fix(b.text);
			if (Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(fix) : r));
		}
	};

	static #markerWordDefinition(blocks, c) {
		// «[Mouseover definition]» then the hovered words then the definition in its own red brackets: rewritten to the form
		// the hover weaving reads, «words [hover definition: …]» (env MOUSEOVERDEF_OFF)
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "MOUSEOVERDEF_OFF"])) return;
		const res = (c.patterns ?? []).map((p) => new RegExp(p, "giu"));
		const open = "\u{1f534}[RED TEXT]", close = "[/RED TEXT]\u{1f534}";
		const fix = (s) => {
			if (typeof s !== "string" || !new RegExp(c.marker_hint, "i").test(s)) return s;
			let t = s;
			for (const re of res) t = t.replace(re, (m, words, def) => `${words.trim()}${open} [hover definition: ${def.replace(/\s+/g, " ").trim()}] ${close}`);
			return t;
		};
		for (const b of blocks) {
			if (typeof b.text === "string") b.text = fix(b.text);
			if (Array.isArray(b.rows)) b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map(fix) : r));
		}
	};

	static #bracketlessRequest(text, normaliser, c) {
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && (process.env[c.env ?? "BRACKETLESSREQ_OFF"] || process.env[c.verb_start_env ?? "BRACKETLESSVERB_OFF"]))) return text;
		const m = /^(\s*)\u{1f534}\[RED TEXT\]([\s\S]*?)\[\/RED TEXT\]\u{1f534}/u.exec(String(text));
		if (!m) return text;
		const inner = m[2], token = inner.trim();
		if (!token || /[[\]]/.test(token) || token.split(/\s+/).length > (c.max_words ?? 5)) return text;
		// a request opens with a request verb or the widget's own name; «Space to drag and drop» is a note about a widget already open
		if (c.start_pattern && !new RegExp(c.start_pattern, "iu").test(token)) return text;
		// a span that ends like a sentence is the writer's note about the widget («Quiz to be self-marked teacher assessed.»), not the request
		if (c.skip_sentence !== false && /[.!?]\s*$/.test(token)) return text;
		// a span typed wholly in capitals is a template label («SUBMISSION CHECKLIST», the back matter), not the writer's request
		if (c.skip_all_caps !== false && /\p{Lu}/u.test(token) && !/\p{Ll}/u.test(token)) return text;
		// a media note («Image; iStock; speech bubbles;») names a picture, not a widget
		if (c.skip_pattern && new RegExp(c.skip_pattern, "iu").test(token)) return text;
		let prim = null; try { prim = normaliser.Parse("[" + token + "]")?.primary ?? null; } catch { prim = null; }
		if (!prim || !(c.directives ?? ["INTERACTIVE"]).includes(prim.directive)) return text;
		if (c.hows && !c.hows.includes(prim.how)) return text;
		const lead = inner.length - inner.trimStart().length;
		const fixed = inner.slice(0, lead) + "[" + inner.slice(lead).replace(/\s*$/, "") + "] ";
		return m[1] + "\u{1f534}[RED TEXT]" + fixed + "[/RED TEXT]\u{1f534}" + String(text).slice(m[0].length);
	};

	/**
	 * Inserts a missing OPENING bracket into one red-span's inner text when the
	 * span opens with a lone "token]" whose token is WHOLLY a known tag. Returns
	 * the repaired inner string, or null when nothing should change (the guard).
	 */
	static #repairLeadingBracket(inner, normaliser, cleanHows, excludeTags) {
		const closeIdx = inner.indexOf("]");
		if (closeIdx < 0) return null;                        // no ] at all
		const openIdx = inner.indexOf("[");
		if (openIdx >= 0 && openIdx < closeIdx) return null;  // a "[" already opens before this "]" → well-formed pair
		const before = inner.slice(0, closeIdx);              // token region incl. leading whitespace
		const token = before.trim();
		if (!token) return null;                              // bare "]"
		let parsed;
		try { parsed = normaliser.Parse("[" + token + "]"); } catch { return null; }
		const prim = parsed && parsed.primary;
		// WHOLE-token match only (clean_hows) — a tag word embedded in prose is how="embedded" and skipped.
		if (!prim || !cleanHows.has(prim.how) || excludeTags.has(prim.tag)) return null;
		const lead = before.length - before.trimStart().length;
		return inner.slice(0, lead) + "[" + inner.slice(lead);
	};

	// =======================================================================
	// XML PARSING (private)
	// =======================================================================

	/**
	 * Reads word/_rels/document.xml.rels into rId → external target URL.
	 *
	 * DATA SHAPE (real sample from OSAH401 Media List.docx):
	 * <Relationship Id="rId8" Type=".../hyperlink"
	 *   Target="https://www.istockphoto.com/photo/fun-dog-…" TargetMode="External"/>
	 *
	 * @param {string} xml
	 * @returns {Map<string,string>}
	 */
	static #parseRels(xml) {
		// (an address wrapped by Outlook's mail check is unwrapped before this: #unwrapMailLinks)
		const rels = new Map();
		// one regex per Relationship element; attribute order can vary, so
		// capture the whole tag then pick attributes out of it
		for (const m of xml.matchAll(/<Relationship\b[^>]*>/g)) {
			const tag = m[0];
			if (!/TargetMode="External"/.test(tag)) continue;
			const id = tag.match(/\bId="([^"]+)"/)?.[1];
			const target = tag.match(/\bTarget="([^"]+)"/)?.[1];
			if (id && target) rels.set(id, this.#decodeXml(target));
		}
		return rels;
	};

	/** An address wrapped by Outlook's mail check gives the address inside it (Input_Doc_Rules hyperlink_targets.mail_wrapper; env MAILWRAP_OFF). */
	static #unwrapMailLinks(xml, rules) {
		const c = rules?.hyperlink_targets?.mail_wrapper;
		if (!c || c.enabled === false || !xml || (typeof process !== "undefined" && process.env && process.env[c.env])) return xml;
		return String(xml).replace(new RegExp(c.pattern, "gi"), (all, enc) => {
			try {
				const u = decodeURIComponent(enc);
				return /^https?:\/\//i.test(u) ? u.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;") : all;
			} catch { return all; }
		});
	}

	/**
	 * THE WRITER'S PASTED PICTURES, read once per document (Input_Doc_Rules.pasted_pictures; env PASTEDPIC_OFF): every
	 * word/media entry's bytes and SHA-256, and the document's rId → media-name map from the rels part (the internal
	 * relationships #parseRels leaves out). Returns null when the rule is off or the document holds no media.
	 * @returns {Promise<{cfg:Object, byId:Map<string,string>, byName:Map<string,Object>, furniture:Set<string>}|null>}
	 */
	static async #readPictures(zip, relsXml, rules) {
		const cfg = rules.pasted_pictures;
		const mode = this.#pictureMode(cfg);
		if (!mode) return null;
		const names = typeof zip.ListEntries === "function" ? zip.ListEntries("word/media/") : [];
		if (!names.length) return null;
		const byId = new Map();
		for (const m of String(relsXml).matchAll(/<Relationship\b[^>]*>/g)) {
			const tag = m[0];
			if (/TargetMode="External"/.test(tag)) continue;
			const id = tag.match(/\bId="([^"]+)"/)?.[1];
			const target = tag.match(/\bTarget="([^"]+)"/)?.[1];
			if (id && target && /(?:^|\/)media\//.test(target)) byId.set(id, this.#decodeXml(target).replace(/^.*?media\//, ""));
		}
		const subtle = (typeof globalThis !== "undefined" && globalThis.crypto && globalThis.crypto.subtle) ? globalThis.crypto.subtle : null;
		const byName = new Map();
		for (const entry of names) {
			const name = entry.slice("word/media/".length);
			if (!name || name.includes("/")) continue;
			let bytes;
			try { bytes = await zip.ReadBytes(entry); } catch { continue; }
			let sha = null;
			if (subtle) {
				try { sha = Array.from(new Uint8Array(await subtle.digest("SHA-256", bytes))).map((b) => b.toString(16).padStart(2, "0")).join(""); } catch { sha = null; }
			}
			byName.set(name, { name, bytes, sha, ext: (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase(), alt: "" });
		}
		return { cfg, mode, pending: [], byId, byName, furniture: new Set((cfg.furniture_sha256 ?? []).map((f) => String(f.sha256 ?? f).toLowerCase())) };
	};

	/**
	 * How the pasted-picture rule runs: "page" (the picture lines reach the pages; pasted_pictures.enabled), "files" (the
	 * pictures ship as files and are listed in the interactives file, no line is created; pasted_pictures.files_only) or null
	 * (off). PASTEDPIC_OFF turns the whole rule off; PASTEDFILES_OFF turns the files-only form off.
	 */
	static #pictureMode(cfg) {
		if (!cfg) return null;
		const envOn = (name) => typeof process !== "undefined" && process.env && process.env[name];
		if (envOn(cfg.env ?? "PASTEDPIC_OFF")) return null;
		if (cfg.enabled !== false) return "page";
		const fo = cfg.files_only;
		if (fo && fo.enabled !== false && !envOn(fo.env ?? "PASTEDFILES_OFF")) return "files";
		return null;
	};

	/** FILES-ONLY mode: a picture-only paragraph right after the writer's red instruction ships as a file too, marked as such (files_only.include_after_red; env PASTEDAFTERRED_OFF). */
	static #filesAfterRed(cfg) {
		const ar = cfg?.files_only?.include_after_red;
		if (!ar || ar.enabled === false) return false;
		return !(typeof process !== "undefined" && process.env && process.env[ar.env ?? "PASTEDAFTERRED_OFF"]);
	};

	/** The words a pasted picture follows, for the interactives file: the paragraph text with the red-span markers, bold markers, equations (their sentinels) and addresses taken out, 80 characters. */
	static #pastedContext(text) {
		return this.#pastedPlain(text).replace(/[\s\S]*?/g, " ").replace(/[-]/g, "").replace(/https?:\/\/\S+/gi, " ").replace(/\*\*/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
	};

	/**
	 * FILES-ONLY mode: admits the pictures the last top-level element collected (rels.pictures.pending), by the same
	 * conditions the picture lines obey — none before the module's content start, none in a picture-only paragraph right
	 * after a mostly red one — and a table's pictures from the content start on. Nothing is added to or removed from the
	 * blocks: an admitted picture is only marked on the registry (it ships; its place is recorded for the interactives file).
	 */
	static #admitPastedFiles(pp, block, blocks, state, isTable = false) {
		if (!pp || pp.mode !== "files") return;
		const pics = pp.pending.splice(0);
		if (isTable && state) { state.lastTable = true; for (const w of state.waiting ?? []) w.next = null; state.waiting = []; }
		// a table before the content start keeps none of its cell picture lines (files_only.place_in_cells)
		if (isTable && block.cellPics && !(state && state.seen)) delete block.cellPics;
		if (!pics.length || !state) return;
		const cfg = pp.cfg;
		if (!state.seen) return;
		let afterRed = false;
		if (!isTable && !block.text.trim()) {
			const prev = blocks.length ? blocks[blocks.length - 1] : null;
			const prevRed = !state.picBlock && !!prev && prev.kind === "para" && typeof prev.redShare === "number" && prev.redShare >= (cfg.red_share_min ?? 50);
			if (cfg.skip_after_red !== false && prevRed && !this.#filesAfterRed(cfg)) return;
			state.picBlock = true;
			afterRed = cfg.skip_after_red !== false && prevRed;
			// «[Image created in Co-pilot]» over the picture itself: the note says where the picture came from, and the picture is the page's own
			if (prevRed && pics.length === 1 && pp.byName.get(pics[0].name) && this.OwnPictures(cfg)) {
				const own = cfg.files_only.include_after_red.own_picture, m = new RegExp(own.pattern, "iu").exec(this.#pastedPlain(prev.text).replace(/\u{1f534}|\[\/?RED TEXT\]/gu, " ").replace(/\s+/g, " ").trim());
				if (m) { const side = (/\b[RL]HS\b/i.exec(m[0]) ?? [""])[0].toUpperCase(); prev.text = Utils.FillTemplate(own.line, { side: side ? " " + side : "", name: pics[0].name }); prev.redShare = 0; delete prev.marks; afterRed = false; }
			}
		}
		for (const p of pics) {
			const rec = pp.byName.get(p.name);
			if (!rec) continue;
			if (!rec.admitted && afterRed) rec.afterRed = true;
			rec.uses = (rec.uses ?? 0) + 1;
			rec.admitted = true;
			if (!rec.where) { rec.w = p.w; rec.h = p.h; rec.order = pp.nextOrder = (pp.nextOrder ?? 0) + 1; rec.where = { page: state.lastPage ?? null, after: state.lastText ?? "", raw: isTable || state.lastTable ? null : state.lastRaw ?? null, own: isTable ? null : block.text }; if (!isTable) (state.waiting ??= []).push(rec.where); }
		}
	};

	/** Is a picture under a note that only says how it was made the page's own (files_only.include_after_red.own_picture; env OWNAIPIC_OFF)? */
	static OwnPictures(cfg) {
		const o = cfg?.files_only?.include_after_red?.own_picture;
		return !!o && o.enabled !== false && this.PlaceInCells(cfg) && !(typeof process !== "undefined" && process.env && process.env[o.env ?? "OWNAIPIC_OFF"]);
	};

	/** FILES-ONLY mode: is a picture pasted into a table cell placed in that cell (files_only.place_in_cells; env PASTEDCELLPIC_OFF)? */
	static PlaceInCells(cfg) {
		if (!cfg || cfg.enabled !== false) return false;
		const fo = cfg.files_only, pc = fo?.place_in_cells;
		if (!fo || fo.enabled === false || !pc || pc.enabled === false) return false;
		const envOn = (name) => typeof process !== "undefined" && process.env && process.env[name];
		return !(envOn(cfg.env ?? "PASTEDPIC_OFF") || envOn(fo.env ?? "PASTEDFILES_OFF") || envOn(pc.env ?? "PASTEDCELLPIC_OFF"));
	};

	/** Is the picture under the writer's note placed after that note on the page (files_only.include_after_red.place_on_page; env PASTEDAFTERREDPLACE_OFF)? */
	static PlaceAfterRed(cfg) {
		if (!cfg || !this.#filesAfterRed(cfg)) return false;
		const pl = cfg.files_only?.include_after_red?.place_on_page;
		if (!pl || pl.enabled === false) return false;
		return !(typeof process !== "undefined" && process.env && process.env[pl.env ?? "PASTEDAFTERREDPLACE_OFF"]);
	};

	/**
	 * One run's pasted picture, admitted by the filter: inline (not floating), at least min_px on both sides, more than
	 * min_bytes, not a template graphic. Returns { name, w, h } (the alt is recorded on the registry record) or null.
	 */
	static #pastedPicture(runXml, pp) {
		const cfg = pp.cfg;
		let rId = null, w = null, h = null, floating = false, descr = "";
		const d = runXml.match(/<w:drawing>([\s\S]*?)<\/w:drawing>/);
		if (d) {
			rId = d[1].match(/<a:blip\b[^>]*\br:embed="([^"]+)"/)?.[1] ?? null;
			const ext = d[1].match(/<wp:extent\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/);
			if (ext) { w = Math.round(parseInt(ext[1], 10) / 9525); h = Math.round(parseInt(ext[2], 10) / 9525); }
			floating = /<wp:anchor\b/.test(d[1]);
			descr = d[1].match(/<wp:docPr\b[^>]*\bdescr="([^"]*)"/)?.[1] ?? "";
		} else {
			const v = runXml.match(/<w:pict\b[\s\S]*?<\/w:pict>/);
			if (!v) return null;
			rId = v[0].match(/<v:imagedata\b[^>]*\br:id="([^"]+)"/)?.[1] ?? null;
			const st = v[0].match(/style="([^"]*)"/)?.[1] ?? "";
			const sw = st.match(/width:([\d.]+)pt/), sh = st.match(/height:([\d.]+)pt/);
			if (sw) w = Math.round(parseFloat(sw[1]) * 96 / 72);
			if (sh) h = Math.round(parseFloat(sh[1]) * 96 / 72);
			floating = /position:\s*absolute/.test(st);
		}
		if (!rId) return null;
		const name = pp.byId.get(rId);
		const rec = name ? pp.byName.get(name) : null;
		if (!rec) return null;
		if (cfg.inline_only !== false && floating) return null;
		const minPx = cfg.min_px ?? 48;
		if (w !== null && h !== null && (w < minPx || h < minPx)) return null;
		if (rec.bytes.length <= (cfg.min_bytes ?? 200)) return null;
		if (rec.sha && pp.furniture.has(rec.sha)) return null;
		if (cfg.alt_from_description !== false && descr && !rec.alt) rec.alt = this.#decodeXml(descr).trim();
		return { name, w, h };
	};

	/** The picture-line test for one line of text (the data's token with its name as a wildcard); test it on #pastedPlain(line). */
	static #pastedLineRe(cfg) {
		const tok = String(cfg?.token ?? "[image] pasted:{name}").replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("\\{name\\}", "\\S+");
		return new RegExp("^" + tok + "$", "i");
	};

	/** A line with the red-span markers removed and its spacing settled — the form #pastedLineRe tests. */
	static #pastedPlain(line) {
		return String(line ?? "").replace(/\u{1f534}\[RED TEXT\] ?| ?\[\/RED TEXT\]\u{1f534}/gu, "").replace(/\s+/g, " ").trim();
	};

	/**
	 * Places a parsed top-level paragraph: the block itself, then one block per picture line it carried (a paragraph with
	 * words puts its pictures after the words — the finished page's order). With skip_after_red, a picture-only block
	 * right after a mostly red paragraph is left out (the picture belongs to the writer's instruction).
	 */
	static #pushWithPictures(blocks, block, rels, rules = null, state = null) {
		const pp = rels?.pictures;
		if (!pp) { blocks.push(block); return; }
		if (pp.mode === "files") {
			// files only: the block goes in as it is; the pictures it carried are admitted on the registry (the words they follow noted)
			if (state) {
				state.lastText = this.#pastedContext(block.text);
				// the paragraph a picture follows and the one after it, as typed (files_only.place_after_words)
				if (String(block.text ?? "").trim()) { state.lastRaw = block.text; state.lastTable = false; for (const w of state.waiting ?? []) w.next = block.text; state.waiting = []; }
				state.lastPage = block.wtPage ?? state.lastPage ?? null;
			}
			this.#admitPastedFiles(pp, block, blocks, state);
			blocks.push(block);
			if (state) {
				if (!state.seen && rules && this.IsContentStart(block, null, rules)) state.seen = true;
				state.picBlock = false;
			}
			return;
		}
		const cfg = pp.cfg;
		const lineRe = this.#pastedLineRe(cfg);
		const prev = blocks.length ? blocks[blocks.length - 1] : null;
		const prevRed = !!prev && prev.kind === "para" && typeof prev.redShare === "number" && prev.redShare >= (cfg.red_share_min ?? 50);
		const onlyPictures = block.text.split("\n").every((l) => !l.trim() || lineRe.test(this.#pastedPlain(l)));
		// no picture before the module's content start: the template's front matter carries the writer's cover and
		// checklist pictures, and a picture block there would itself read as the content start (every lesson folds away)
		const before = !!state && !state.seen;
		if (onlyPictures && (before || (cfg.skip_after_red !== false && prevRed))) return;
		const extra = block.pictures ?? null;
		if (extra) delete block.pictures;
		blocks.push(block);
		if (state && !state.seen && rules && this.IsContentStart(block, null, rules)) state.seen = true;
		if (extra && !before && !(block.redShare !== null && block.redShare >= (cfg.red_share_min ?? 50))) {
			for (const t of extra) blocks.push({ kind: "para", text: t, links: [], wtPage: block.wtPage, list: "", listLevel: 0 });
		}
	};

	/**
	 * Removes the pasted-picture lines from a document that is NOT the Writers Template (a separate Media List, a
	 * reference document): their pictures never reach a page. Edits the blocks in place and returns them.
	 */
	static StripPastedTokens(blocks) {
		const cfg = DataService.Data.InputDocRules?.pasted_pictures;
		if (!cfg || (cfg.enabled === false && !this.PlaceInCells(cfg)) || !Array.isArray(blocks)) return blocks;
		const lineRe = this.#pastedLineRe(cfg);
		const marker = DataService.Data.InputDocRules.table_markers?.in_cell_line_break ?? " / ";
		for (let i = blocks.length - 1; i >= 0; i--) {
			const b = blocks[i];
			if (!b) continue;
			if (b.kind === "para" && typeof b.text === "string" && b.text.indexOf("pasted:") >= 0 && b.text.split("\n").some((l) => lineRe.test(this.#pastedPlain(l)))) {
				const kept = b.text.split("\n").filter((l) => !lineRe.test(this.#pastedPlain(l)));
				if (kept.join("").trim()) b.text = kept.join("\n"); else blocks.splice(i, 1);
			} else if (b.kind === "table" && Array.isArray(b.rows)) {
				b.rows = b.rows.map((row) => this.StripPastedCells(row, marker));
			}
		}
		return blocks;
	};

	/** The same for one table row's cell strings (the cell's lines are joined by the in-cell marker). */
	static StripPastedCells(cells, marker) {
		const cfg = DataService.Data.InputDocRules?.pasted_pictures;
		if (!cfg || (cfg.enabled === false && !this.PlaceInCells(cfg)) || !Array.isArray(cells)) return cells;
		const lineRe = this.#pastedLineRe(cfg);
		const sep = marker ?? (DataService.Data.InputDocRules.table_markers?.in_cell_line_break ?? " / ");
		return cells.map((c) => typeof c === "string" && c.indexOf("pasted:") >= 0
			? c.split(sep).filter((l) => !lineRe.test(this.#pastedPlain(l))).join(sep) : c);
	};

	/**
	 * Reads word/numbering.xml just deeply enough to answer one question
	 * per numId: bullet list or numbered list?
	 *
	 * HOW: numId → abstractNumId → the ilvl-0 numFmt ("bullet"/"decimal"/…).
	 *
	 * @param {string} xml
	 * @returns {Map<string,string>} numId → "bullet" | "number"
	 */
	static #parseNumbering(xml) {
		const formats = new Map();
		if (!xml) return formats;

		// abstractNumId → first numFmt val
		const abstractFmt = new Map();
		for (const m of xml.matchAll(/<w:abstractNum w:abstractNumId="(\d+)"[\s\S]*?(?=<w:abstractNum |<\/w:numbering>)/g)) {
			const fmt = m[0].match(/<w:numFmt w:val="(\w+)"/)?.[1];
			abstractFmt.set(m[1], fmt === "bullet" ? "bullet" : "number");
		}
		// numId → abstractNumId
		for (const m of xml.matchAll(/<w:num w:numId="(\d+)"[^>]*>\s*<w:abstractNumId w:val="(\d+)"/g)) {
			formats.set(m[1], abstractFmt.get(m[2]) ?? "bullet");
		}
		// THE KIND OF EACH LEVEL: numId → { ilvl: "bullet" | "number" } from the abstract list's own w:lvl definitions,
		// so a bulleted sub-level under a numbered list is read as bullets (list_numbering.level_format; #parseParagraph)
		const absLevelFmt = new Map();
		for (const m of xml.matchAll(/<w:abstractNum w:abstractNumId="(\d+)"[\s\S]*?(?=<w:abstractNum |<w:num |<\/w:numbering>)/g)) {
			const lv = {};
			for (const l of m[0].matchAll(/<w:lvl w:ilvl="(\d+)"[\s\S]*?<\/w:lvl>/g)) {
				const f = l[0].match(/<w:numFmt w:val="(\w+)"/)?.[1];
				if (f) lv[l[1]] = f === "bullet" ? "bullet" : (f === "none" ? null : "number");
			}
			absLevelFmt.set(m[1], lv);
		}
		formats.levelFmt = new Map();
		for (const m of xml.matchAll(/<w:num w:numId="(\d+)"[^>]*>\s*<w:abstractNumId w:val="(\d+)"/g)) {
			formats.levelFmt.set(m[1], absLevelFmt.get(m[2]) ?? {});
		}
		// THE COUNTING SIDE — what Word needs to show each numbered paragraph's own number:
		// numId → abstractNumId, each abstract list's per-level w:start, and each numId's
		// per-level w:lvlOverride/w:startOverride. #parseParagraph advances the counters
		// (one per abstract list, one slot per level) in document order.
		const abstractOf = new Map(), levelStart = new Map(), overrides = new Map();
		for (const m of xml.matchAll(/<w:abstractNum w:abstractNumId="(\d+)"[\s\S]*?(?=<w:abstractNum |<w:num |<\/w:numbering>)/g)) {
			const starts = {};
			for (const lv of m[0].matchAll(/<w:lvl w:ilvl="(\d+)"[\s\S]*?<\/w:lvl>/g)) {
				const s = lv[0].match(/<w:start w:val="(\d+)"/)?.[1];
				starts[lv[1]] = s ? Number(s) : 1;
			}
			levelStart.set(m[1], starts);
		}
		for (const m of xml.matchAll(/<w:num w:numId="(\d+)"[^>]*>([\s\S]*?)<\/w:num>/g)) {
			const abs = m[2].match(/<w:abstractNumId w:val="(\d+)"/)?.[1];
			if (abs) abstractOf.set(m[1], abs);
			const ov = new Map();
			for (const o of m[2].matchAll(/<w:lvlOverride w:ilvl="(\d+)"[^>]*>([\s\S]*?)<\/w:lvlOverride>/g)) {
				const s = o[2].match(/<w:startOverride w:val="(\d+)"/)?.[1];
				if (s) ov.set(Number(o[1]), Number(s));
			}
			if (ov.size) overrides.set(m[1], ov);
		}
		formats.wordCount = { abstractOf, levelStart, overrides, counters: new Map(), restarted: new Set() };
		return formats;
	};

	/**
	 * The number Word shows on one numbered paragraph, advancing that list's counters:
	 * the counter of its level steps on (from the level's w:start), every deeper level
	 * resets, and a numId's w:startOverride restarts its level the first time that numId
	 * is met. Counters are kept per ABSTRACT list, so two numIds sharing one abstract list
	 * continue each other, as Word numbers them.
	 *
	 * @param {Object} wc - numFormats.wordCount (from #parseNumbering)
	 * @param {string} numId
	 * @param {number} level - the paragraph's w:ilvl
	 * @returns {number}
	 */
	/**
	 * The kind ("bullet" | "number") Word gives one LEVEL of a list — the abstract list's own w:lvl numFmt for that ilvl —
	 * or null when the rule is off or the level defines none (the caller keeps the list's level-0 kind).
	 * Data Input_Doc_Rules.list_numbering.level_format; env LISTLEVELFMT_OFF.
	 *
	 * @param {Map} numFormats - from #parseNumbering (its levelFmt)
	 * @param {string} numId
	 * @param {number} level - the paragraph's w:ilvl
	 * @param {Object} rules - Input_Doc_Rules
	 * @returns {string|null}
	 */
	static #levelKind(numFormats, numId, level, rules) {
		const lf = rules?.list_numbering?.level_format;
		if (!lf || lf.enabled === false || !numFormats?.levelFmt) return null;
		if (typeof process !== "undefined" && process.env && process.env[lf.env ?? "LISTLEVELFMT_OFF"]) return null;
		const k = numFormats.levelFmt.get(String(numId))?.[String(level)];
		return k === "bullet" || k === "number" ? k : null;
	};

	static #wordListNumber(wc, numId, level) {
		const abs = wc.abstractOf.get(numId) ?? `num${numId}`;
		let ctr = wc.counters.get(abs);
		if (!ctr) { ctr = []; wc.counters.set(abs, ctr); }
		const startOf = (lv) => wc.levelStart.get(abs)?.[lv] ?? 1;
		const ov = wc.overrides.get(numId);
		const key = `${numId}:${level}`;
		if (ov && ov.has(level) && !wc.restarted.has(key)) {
			wc.restarted.add(key);
			ctr[level] = ov.get(level) - 1;
		}
		ctr[level] = (typeof ctr[level] === "number" ? ctr[level] : startOf(level) - 1) + 1;
		ctr.length = level + 1;
		return ctr[level];
	};

	/**
	 * Parses word/comments.xml into id → { author, text }.
	 *
	 * Word stores each comment as <w:comment w:id="N" w:author="…" w:date="…"
	 * w:initials="…"> … <w:p><w:r><w:t>text</w:t></w:r></w:p> … </w:comment>.
	 * Comments never nest, so the close tag is unambiguous. We keep the author
	 * (the Office display name — the same name later checked against the
	 * author whitelist) and the joined run text; the
	 * anchor (WHICH content the comment is attached to) comes from the
	 * commentRangeStart markers in document.xml, matched by id in #parseDocument.
	 *
	 * @param {string} xml - word/comments.xml content ("" when the part is absent)
	 * @returns {Map<string,{author:string,text:string}>}
	 */
	static #parseComments(xml) {
		const map = new Map();
		if (!xml) return map;
		const re = /<w:comment\b([^>]*)>([\s\S]*?)<\/w:comment>/g;
		for (const m of xml.matchAll(re)) {
			const id = m[1].match(/\bw:id="([^"]*)"/)?.[1];
			if (id === undefined) continue;
			const author = this.#decodeXml(m[1].match(/\bw:author="([^"]*)"/)?.[1] ?? "");
			const text = [...m[2].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)]
				.map((t) => this.#decodeXml(t[1])).join("");
			map.set(id, { author, text: text.replace(/\s+/g, " ").trim() });
		}
		return map;
	};

	/**
	 * The main walk: document.xml → ordered blocks.
	 *
	 * HOW IT WORKS:
	 * Word nests tables inside w:tbl and paragraphs inside w:p. We split the
	 * body into top-level chunks by scanning for w:p / w:tbl at depth 0 of
	 * the body, then parse each chunk. (Nested tables inside cells are rare
	 * in writers templates; a nested table's text simply joins its cell.)
	 *
	 * @param {string} xml - word/document.xml content
	 * @param {Map} rels - rId → URL
	 * @param {Map} numFormats - numId → bullet|number
	 * @param {Object} rules - Input_Doc_Rules.json
	 * @returns {Object[]} blocks
	 */
	static #parseDocument(xml, rels, numFormats, rules, comments = new Map()) {
		const blocks = [];
		// COMMENT ANCHORING: a <w:commentRangeStart> marker inside a chunk of
		// XML tells us which block a Word comment belongs to; we surface that
		// note JUST BEFORE the block it's anchored to. A comment anchored
		// inside an EMPTY paragraph (e.g. a comment left on an embedded image
		// with no text of its own) would otherwise be silently lost once that
		// empty block gets dropped, so instead we CARRY such comments forward
		// and attach them to the next block that actually survives — the
		// nearest real element after the anchor point.
		let pendingComments = [];
		let _lastParaEnd = -1;   // where the last kept paragraph ended (a blank paragraph or a table after it leaves text between)
		const findComments = (chunkXml, isTable = false) => {
			const found = [];
			if (!comments.size) return found;
			const seen = new Set();
			for (const cm of chunkXml.matchAll(/<w:commentRangeStart\b[^>]*\bw:id="([^"]*)"/g)) {
				const id = cm[1];
				if (seen.has(id)) continue;
				seen.add(id);
				const c = comments.get(id);
				if (!c) continue;
				// When a comment is anchored inside a TABLE row (this happens
				// on the Media List document), also capture that row's
				// hyperlink URL. Later on, this lets us match the comment to
				// whichever BODY element links the same piece of media, so the
				// note appears next to the media itself instead of being
				// stuck inside the raw media-list table.
				let rowUrl = null;
				if (isTable) {
					const s = chunkXml.lastIndexOf("<w:tr", cm.index);
					const e = s >= 0 ? chunkXml.indexOf("</w:tr>", cm.index) : -1;
					if (s >= 0 && e > s) {
						const rid = chunkXml.slice(s, e).match(/r:id="([^"]+)"/)?.[1];
						if (rid && rels && rels.get(rid)) rowUrl = rels.get(rid);
					}
				}
				found.push(rowUrl ? { ...c, rowUrl } : { ...c });
			}
			return found;
		};
		// page counter (Writers Template pagination) — bumped by Word's own
		// w:lastRenderedPageBreak records + explicit page breaks; feeds the
		// media list's WTPg No. → lesson mapping for acks grouping
		const page = { current: rules.wt_page_tracking.first_page_number };

		// body = everything inside <w:body> … </w:body>
		// A TEXT BOX IS READ ONCE, AFTER THE PARAGRAPH THAT ANCHORS IT. Word stores a text box twice inside
		// <mc:AlternateContent> (a DrawingML copy and a VML copy), in a run of its anchoring paragraph. Read in place,
		// the anchor closes at the box's first inner paragraph — that paragraph takes the anchor run's colour, the
		// anchor's words after the box are lost — and every later box paragraph is read once per copy. The boxes are
		// lifted out of their runs before the walk, one copy each (#liftTextBoxes).
		// Data: Input_Doc_Rules.paragraph.textbox_lift   Env toggle: TXBXLIFT_OFF
		const _tbl = rules.paragraph?.textbox_lift;
		const _bodyXml = xml.slice(xml.indexOf("<w:body>") + 8, xml.lastIndexOf("</w:body>"));
		{
			const _tr = rules.paragraph?.tab_run_table, _bc = _tr?.box_columns;
			const _on = (c, e) => !!c && c.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[c.env ?? e]);
			DocxExtractor.#txbxMark = !!_tr && _tr.enabled !== false && (_on(_bc, "TABBOXCOLS_OFF") || _on(_tr?.box_pairs, "TABBOXPAIRS_OFF"));   // each form has its own switch
		}
		const _liftedBody = _tbl && _tbl.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[_tbl.env ?? "TXBXLIFT_OFF"])
			? this.#liftTextBoxes(_bodyXml, _tbl) : _bodyXml;
		const body = this.#unwrapProofTables(_liftedBody, rules);

		// walk top-level elements: tables first (they contain paragraphs,
		// so we must not double-read their inner w:p as body paragraphs)
		let pos = 0;
		let ntPending = null;   // a table that holds a table: its rows after the last such row, read when reached
		const _pstate = { seen: false };   // the module's content start seen — no picture block before it (the template's front-matter pictures)
		let restFrom = Infinity, restUntil = -1, prevAt = -1, prevLen = 0;   // the lines of a table cell read after its inner table (marked _tableRest)
		while (pos < body.length) {
			if (prevAt >= restFrom && prevAt < restUntil) for (let k = prevLen; k < blocks.length; k++) blocks[k]._tableRest = true;
			prevLen = blocks.length;
			const nextP = body.indexOf("<w:p ", pos);
			const nextP2 = body.indexOf("<w:p>", pos);
			const nextTbl = body.indexOf("<w:tbl>", pos);
			// earliest of the three markers (-1 = not found → Infinity)
			const candidates = [
				[nextP < 0 ? Infinity : nextP, "p"],
				[nextP2 < 0 ? Infinity : nextP2, "p"],
				[nextTbl < 0 ? Infinity : nextTbl, "tbl"],
			].sort((a, b) => a[0] - b[0]);
			const [at, kind] = candidates[0];
			prevAt = at;
			// the outer table's rows after its last row that holds a table, reached: read them as its continuation
			if (ntPending && at >= ntPending.stopAt) {
				const cont = this.#parseTable(ntPending.xml, rels, page, rules, numFormats);
				if (cont.rows.some((cells) => (cells ?? []).some((c) => String(c ?? "").trim()))) {
					cont.continuesTable = true;
					const found = findComments(ntPending.xml, true);
					const all = pendingComments.length ? [...pendingComments, ...found] : found;
					pendingComments = [];
					if (all.length) cont.comments = all;
					blocks.push(cont);
				}
				pos = ntPending.end;
				ntPending = null;
				continue;
			}
			if (at === Infinity) break;

			// A SELF-CLOSED empty paragraph (<w:p w14:paraId=".."/> — Word's shorthand
			// for an empty paragraph, as in CHFUN01) has no </w:p> at all. It carries no
			// content, so as a top-level block it is simply skipped; letting it fall
			// through to #findClose would mis-count it as an OPEN with no CLOSE (see the
			// matching guard there). Data: paragraph.self_closed_skip.
			// Env toggle: SELFCLOSEP_OFF.
			if (kind === "p" && this.#selfClosedSkipOn(rules)) {
				const gt = body.indexOf(">", at);
				if (gt > 0 && body[gt - 1] === "/") { pos = gt + 1; continue; }
			}

			if (kind === "tbl") {
				const end = this.#findClose(body, at, "w:tbl");
				const tableXml = body.slice(at, end);
				// A TABLE THAT HOLDS A TABLE (Input_Doc_Rules.nested_tables; env NESTEDTBL_OFF): read as before up to the end of the
				// last row that holds a table (the outer table closes at the inner table's close, the rest of that row follows as
				// paragraphs — the writer's notes there start the activities); the outer table's rows after it are read as the same
				// table's continuation, not as loose paragraphs
				const ntail = this.#nestedTablesOn(rules) ? this.#nestedTail(tableXml) : null;
				let readTo = end;
				if (ntail) {
					this.#ntSplit = true;
					this.#ntOff = true;
					try { readTo = this.#findClose(body, at, "w:tbl"); } finally { this.#ntOff = false; }
					if (ntail.at >= 0 && !ntPending) ntPending = { stopAt: at + ntail.at, xml: ntail.xml, end };
				}
				if (at >= restUntil) { const te = this.#tableTrueEnd(body, at); if (te > readTo) { restFrom = readTo; restUntil = te; } }
				const readXml = body.slice(at, readTo);
				const tblBlock = this.#parseTable(readXml, rels, page, rules, numFormats);
				// THE PICTURE'S CAPTION REQUEST IN A TABLE CELL GOES. GEFUN01's «du / ihr / Sie» table types under each cell's pasted picture
				// a red «[Caption image of 1 pretzel man AV#8]» (the designer's request for the picture's caption); the published page
				// (GEFUN01_0_0 lines 500–510) builds the table with the pictures and the cells' words, the requests dropped. Kept in the
				// cell, the request is a tag the page cannot show, so the whole table went to the hand-off page (the leak guard). A cell's
				// red piece that is only such a request is removed. Only GEFUN01 types «[Caption image of …]» (GENO901's numbered
				// «[Caption image 54]» lines are another form and are left). Data tables.caption_request_in_cell {pattern}; env CELLCAPREQ_OFF.
				{
					const _cr = rules.tables?.caption_request_in_cell;
					if (_cr && _cr.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[_cr.env ?? "CELLCAPREQ_OFF"])
						&& Array.isArray(tblBlock?.rows)) {
						const re = new RegExp("\\s*\u{1f534}\\[RED TEXT\\]\\s*(?:" + _cr.pattern + ")\\s*\\[\\/RED TEXT\\]\u{1f534}\\s*", "giu");
						// a red Media List request in a cell that also types as many stock-photo addresses: the address is the picture, the request goes
						const ml = _cr.media_list_with_address && _cr.media_list_with_address.enabled !== false
							? new RegExp("\\s*\u{1f534}\\[RED TEXT\\]\\s*(?:" + _cr.media_list_with_address.pattern + ")\\s*\\[\\/RED TEXT\\]\u{1f534}\\s*", "giu") : null;
						const addrRe = new RegExp(_cr.media_list_with_address?.address_pattern ?? "istockphoto\\.com\\/", "gi");
						// the Media List decision is the whole cell's (its requests against its addresses); a cell's writer paragraphs are
						// stripped one by one, the emptied ones dropped, and the cell's text re-joined from them so it still reads as paragraphs
						const dropMl = (cell) => {
							if (!ml || typeof cell !== "string") return false;
							const asks = (cell.match(ml) ?? []).length;
							const addrs = new Set((cell.match(new RegExp(addrRe.source + "[^\\s\\]]*", "gi")) ?? []).map((x) => x.match(/gm\d+/)?.[0] ?? x)).size;
							// only in a cell that also types a caption request (GEFUN01's form); elsewhere (GENO901's flag table) the request
							// beside its address is what the existing picture rule reads
							re.lastIndex = 0;
							const cap = re.test(cell);
							re.lastIndex = 0;
							return cap && asks > 0 && addrs >= asks;
						};
						const strip = (cell, ml2) => {
							if (typeof cell !== "string" || !cell.includes("\u{1f534}")) return cell;
							let out = cell.replace(re, (m) => (/\n/.test(m) ? "\n" : " "));
							if (ml2) out = out.replace(ml, (m) => (/\n/.test(m) ? "\n" : " "));
							return out.replace(/^ +| +$/g, "");
						};
						const marker = rules.table_markers?.in_cell_line_break ?? " / ";
						const paras = Array.isArray(tblBlock.cellParas) && tblBlock.cellParas.length === tblBlock.rows.length ? tblBlock.cellParas : null;
						tblBlock.rows = tblBlock.rows.map((row, ri) => (Array.isArray(row) ? row.map((cell, ci) => {
							if (typeof cell !== "string" || !cell.includes("\u{1f534}")) return cell;
							const m2 = dropMl(cell);
							const pa = paras && Array.isArray(paras[ri]) ? paras[ri][ci] : null;
							if (Array.isArray(pa) && pa.join(marker) === cell) {
								const kept = pa.map((x) => strip(x, m2)).filter((x) => String(x ?? "").trim());
								paras[ri][ci] = kept;
								return kept.join(marker);
							}
							return strip(cell, m2).replace(/ \/(?: +\/)+ /g, marker).replace(/^\s*\/ +| +\/\s*$/g, "");
						}) : row));
					}
				}
				const found = findComments(readXml, true);
				const all = pendingComments.length ? [...pendingComments, ...found] : found;
				pendingComments = [];
				if (all.length) tblBlock.comments = all;
				this.#admitPastedFiles(rels?.pictures, tblBlock, blocks, _pstate, true);
				blocks.push(tblBlock);
				pos = readTo;
				continue;
			} else {
				// THE TAB-ALIGNED LINES ARE A TABLE (Input_Doc_Rules.paragraph.tab_run_table; env TABRUNTABLE_OFF).
				{
					const tr = this.#tabRunTable(body, at, rels, page, rules, numFormats);
					if (tr) {
						this.#admitPastedFiles(rels?.pictures, tr.block, blocks, _pstate, true);
						blocks.push(tr.block);
						pos = tr.end;
						continue;
					}
				}
				const end = this.#findClose(body, at, "w:p");
				const paraXml = body.slice(at, end);
				const block = this.#parseParagraph(paraXml, rels, numFormats, page, rules);
				// the title Word keeps on a pasted video thumbnail (its picture's description), read by MediaBuilder's video-list
				// matching (Emit_Templates elements.media_list_item_row.context_row); a picture-only paragraph's goes on the block before it
				if (paraXml.includes('descr="')) {
					const _alts = [...paraXml.matchAll(/<wp:docPr\b[^>]*\bdescr="([^"]+)"/g)].map((m) => this.#decodeXml(m[1]).trim()).filter(Boolean);
					const _to = block.text.trim() ? block : blocks[blocks.length - 1];
					if (_alts.length && _to) (_to.picAlts ??= []).push(..._alts);
				}
				const found = findComments(paraXml);
				// keep empty paragraphs out — they carry no content and the
				// corpus form separates blocks with blank lines anyway
				if (block.text.trim()) {
					const all = pendingComments.length ? [...pendingComments, ...found] : found;
					pendingComments = [];
					if (all.length) block.comments = all;
					// typed straight under the paragraph before it, no blank line or table between (read by the verse rule,
					// Emit_Templates body_region.list_nesting.verse_lines)
					if (_lastParaEnd >= 0 && !body.slice(_lastParaEnd, at).trim()) block.tight = true;
					_lastParaEnd = end;
					this.#pushWithPictures(blocks, block, rels, rules, _pstate);
				} else {
					this.#admitPastedFiles(rels?.pictures, block, blocks, _pstate);   // files only: a picture-only paragraph is dropped as before; its pictures are admitted
				}
				if (!block.text.trim() && found.length) {
					// anchor sits in an empty (e.g. image-only) paragraph that is dropped —
					// carry its comments to the next kept block (nearest real element after).
					pendingComments.push(...found);
				}
				pos = end;
			}
		}
		// any comments whose anchor trailed the last real content attach to the last block
		if (pendingComments.length && blocks.length) {
			const last = blocks[blocks.length - 1];
			last.comments = last.comments ? [...last.comments, ...pendingComments] : pendingComments;
		}
		return blocks;
	};

	/**
	 * Lifts every text box out of the run that anchors it (Input_Doc_Rules.paragraph.textbox_lift). Each top-level
	 * <mc:AlternateContent> that holds a <w:txbxContent> is cut from its run, and the content of every text box in ONE
	 * copy of it (cfg.copy: "choice" — the DrawingML copy — or "fallback", the other copy when the first holds no text
	 * box) is placed right after the close of the anchoring paragraph, boxes in document order. A box inside a box
	 * arrives at the top level with its own <mc:AlternateContent> and is lifted on the next pass.
	 *
	 * @param {string} body - the XML inside <w:body>
	 * @param {object} cfg - the textbox_lift data block
	 * @returns {string} the body with every text box lifted
	 */
	static #liftTextBoxes(body, cfg) {
		const passes = Number(cfg.max_passes ?? 4);
		// the words of a stretch of XML, every text box inside it left out
		const words = (x) => {
			let t = x;
			for (const [a, b] of this.#topSpans(x, "mc:AlternateContent").reverse()) t = t.slice(0, a) + t.slice(b);
			return [...t.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join("").trim();
		};
		for (let pass = 0; pass < passes; pass++) {
			const tables = cfg.scope === "body" ? this.#topSpans(body, "w:tbl") : [];
			const spans = this.#topSpans(body, "mc:AlternateContent")
				.filter(([s, e]) => body.slice(s, e).includes("<w:txbxContent")
					&& !tables.some(([ta, tb]) => ta < s && e <= tb));
			if (!spans.length) break;
			const ops = [];
			for (let k = 0; k < spans.length; k++) {
				const [s, e] = spans[k];
				// the anchoring paragraph's own close: the first </w:p> after the box that is not inside a later box
				let c = body.indexOf("</w:p>", e);
				for (let j = k + 1; j < spans.length && c >= 0 && spans[j][0] < c; j++) {
					if (c < spans[j][1]) c = body.indexOf("</w:p>", spans[j][1]);
				}
				const ac = body.slice(s, e);
				const ch = this.#topSpans(ac, "mc:Choice")[0];
				const fb = this.#topSpans(ac, "mc:Fallback", ch ? ch[1] : 0)[0];
				const order = cfg.copy === "fallback" ? [fb, ch] : [ch, fb];
				const copy = order.map((sp) => (sp ? ac.slice(sp[0], sp[1]) : "")).find((x) => x.includes("<w:txbxContent")) ?? "";
				const inner = this.#topSpans(copy, "w:txbxContent").map(([a, b]) => {
					const box = copy.slice(a, b);
					return box.slice(box.indexOf(">") + 1, box.lastIndexOf("</w:txbxContent>"));
				}).join("");
				// an INLINE box (it sits in the line like a character) of one paragraph, with the anchor's words on both
				// sides, keeps its runs in place: the sentence reads through it
				const paras = this.#topSpans(inner, "w:p");
				if (cfg.inline_in_place && /<wp:inline\b/.test(ac) && paras.length === 1) {
					let p0 = Math.max(body.lastIndexOf("<w:p ", s), body.lastIndexOf("<w:p>", s));
					for (let j = k - 1; j >= 0; j--) {
						if (spans[j][0] < p0 && p0 < spans[j][1]) p0 = Math.max(body.lastIndexOf("<w:p ", spans[j][0]), body.lastIndexOf("<w:p>", spans[j][0]));
					}
					if (p0 >= 0 && c > e && words(body.slice(p0, s)) && words(body.slice(e, c))) {
						const para = inner.slice(paras[0][0], paras[0][1]);
						const runs = para.slice(para.indexOf(">") + 1, para.lastIndexOf("</w:p>")).replace(/<w:pPr\b[\s\S]*?<\/w:pPr>/, "");
						ops.push({ at: s, end: e, text: `</w:r>${runs}<w:r>` });
						continue;
					}
				}
				ops.push({ at: s, end: e, text: "" });
				// THE WORDS DRAWN ON A PICTURE ARE THE PICTURE'S, NOT THE PAGE'S (textbox_lift.picture_words): a text box whose anchoring
				// paragraph also holds a picture, or that follows a paragraph opening with the writer's [Image] request, is the label or
				// the equation drawn over the picture; printed as loose paragraphs it is text the human page does not have. Its words
				// are kept in one red note naming them, so no writer's word is lost.
				let liftedInner = inner;
				const pw = cfg.picture_words;
				if (pw && pw.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[pw.env ?? "TBOXPICNOTE_OFF"])) {
					const boxWords = [...inner.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)]
						.map((pm) => [...pm[0].matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join("").replace(/\s+/g, " ").trim())
						.filter(Boolean);
					if (boxWords.length && !boxWords.some((w) => w.includes("[") || w.includes("]")) && boxWords.join(" ").length <= (pw.max_chars ?? 200)) {
						let p0 = Math.max(body.lastIndexOf("<w:p ", s), body.lastIndexOf("<w:p>", s));
						const anchorXml = p0 >= 0 && c > e ? body.slice(p0, c + 6) : "";
						let bare = anchorXml;
						for (const [x, y] of this.#topSpans(bare, "mc:AlternateContent").reverse()) bare = bare.slice(0, x) + bare.slice(y);
						const anchorHasPicture = /<w:drawing\b|<w:pict\b|<pic:pic\b|<v:imagedata\b/.test(bare);
						// the paragraph before the anchor: the writer's [Image] request
						let prevImage = false;
						// walking back over empty and picture-only paragraphs, the first paragraph with words is the writer's [Image] request
						let cur = p0;
						for (let hop = 0; hop < (pw.look_back ?? 6) && cur > 0; hop++) {
							const pe = body.lastIndexOf("</w:p>", cur);
							const ps = pe > 0 ? Math.max(body.lastIndexOf("<w:p ", pe), body.lastIndexOf("<w:p>", pe)) : -1;
							if (ps < 0) break;
							const w = words(body.slice(ps, pe));
							if (w) { prevImage = new RegExp(pw.prior_image_pattern ?? "^\\s*\\[\\s*image\\b", "i").test(w); break; }
							cur = ps;
						}
						if ((pw.anchor_has_picture !== false && anchorHasPicture) || prevImage) {
							const note = `[${pw.note_lead ?? "Words drawn on the picture:"} ${boxWords.join(" / ")}]`.replace(/&/g, "&amp;").replace(/</g, "&lt;");
							liftedInner = `<w:p><w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t xml:space="preserve">${note}</w:t></w:r></w:p>`;
						}
					}
				}
				// a lifted line holding a tab is marked as a text-box line, for the tab-column reading (paragraph.tab_run_table.box_columns)
				if (DocxExtractor.#txbxMark && /<w:tab\/>|<w:t(?:\s[^>]*)?>[^<]*\t/.test(liftedInner)) {
					liftedInner = liftedInner.replace(/<w:p(\s|>)(?:(?!<\/w:p>)[\s\S])*?(?:<w:tab\/>|<w:t(?:\s[^>]*)?>[^<]*\t)/g, (m, sp) => "<w:p w:pfTxbx=\"1\"" + (sp === ">" ? ">" : " ") + m.slice(4 + sp.length));
				}
				ops.push({ at: c < 0 ? body.length : c + 6, end: null, text: liftedInner });
			}
			// apply in position order (a cut always starts inside its anchor, before the anchor's close)
			ops.sort((x, y) => x.at - y.at || (x.end === null) - (y.end === null));
			const out = [];
			let pos = 0;
			for (const op of ops) {
				out.push(body.slice(pos, op.at), op.text);
				pos = op.end ?? op.at;
			}
			out.push(body.slice(pos));
			body = out.join("");
		}
		return body;
	};

	/**
	 * The top-level spans of one element in a string, nesting counted ([start, end) pairs, end just past the close
	 * tag). A self-closed open (<tag … />) has no span.
	 *
	 * @param {string} xml - the text being scanned
	 * @param {string} tag - element name, e.g. "mc:AlternateContent"
	 * @param {number} [from] - where to start scanning
	 * @returns {Array<[number, number]>} the spans, in order
	 */
	static #topSpans(xml, tag, from = 0) {
		const open = `<${tag}`, close = `</${tag}>`;
		const spans = [];
		let depth = 0, start = -1, i = from;
		while (i < xml.length) {
			const o = xml.indexOf(open, i), c = xml.indexOf(close, i);
			if (c < 0) break;
			if (o >= 0 && o < c) {
				const nx = xml[o + open.length];
				if (nx !== ">" && nx !== " " && nx !== "/") { i = o + open.length; continue; }
				const gt = xml.indexOf(">", o);
				if (gt < 0) break;
				i = gt + 1;
				if (xml[gt - 1] === "/") continue;
				if (depth === 0) start = o;
				depth++;
			} else {
				i = c + close.length;
				if (depth === 0) continue;
				depth--;
				if (depth === 0) { spans.push([start, i]); start = -1; }
			}
		}
		return spans;
	};

	/**
	 * Finds the index just past the matching close tag, handling nesting
	 * (tables nest tables; paragraphs never nest paragraphs but the same
	 * scanner serves both).
	 *
	 * @param {string} xml - the text being scanned
	 * @param {number} start - index of the opening tag
	 * @param {string} tag - element name, e.g. "w:tbl"
	 * @returns {number} index just after the close tag
	 */
	static #findClose(xml, start, tag) {
		const open = `<${tag}`;
		const close = `</${tag}>`;
		const scSkip = this.#selfClosedSkipOn();
		// a table's (row's, cell's) own settings element — <w:tblPr>, <w:trPr>, <w:tcPr> — only LOOKS like an open: it is passed by,
		// so a table that holds a table closes at its own close, not the inner one's (Input_Doc_Rules.nested_tables; env NESTEDTBL_OFF)
		const ntSkip = tag !== "w:p" && this.#nestedTablesOn();
		let depth = 0;
		let i = start;
		while (i < xml.length) {
			const nextOpen = xml.indexOf(open, i);
			const nextClose = xml.indexOf(close, i);
			if (nextClose < 0) return xml.length;
			if (ntSkip && nextOpen >= 0 && nextOpen < nextClose
				&& xml[nextOpen + open.length] !== ">" && xml[nextOpen + open.length] !== " ") { i = nextOpen + open.length; continue; }
			// an opening tag like <w:tblPr would false-match <w:tbl —
			// require the next char to close the name (space or >)
			if (nextOpen >= 0 && nextOpen < nextClose
				&& (xml[nextOpen + open.length] === ">" || xml[nextOpen + open.length] === " ")) {
				// A SELF-CLOSED element (<w:p .../> — Word's empty-paragraph
				// shorthand, common in table cells) has NO matching close tag.
				// Counting it as an open would ratchet the depth up one for ever,
				// so a textbox-carrying paragraph whose scan passes one would NEVER
				// find its close and would swallow the rest of the document into
				// ONE giant block (as in CHFUN01 and TRR203). A self-closed open
				// contributes NOTHING to depth — skip past it.
				// Data: Input_Doc_Rules.paragraph.self_closed_skip.
				// Env toggle: SELFCLOSEP_OFF (counts it as an open).
				if (scSkip) {
					const gt = xml.indexOf(">", nextOpen);
					if (gt > 0 && xml[gt - 1] === "/") { i = gt + 1; continue; }
				}
				depth++;
				i = nextOpen + open.length;
			} else {
				depth--;
				i = nextClose + close.length;
				if (depth === 0) return i;
			}
		}
		return xml.length;
	};

	/**
	 * Is the self-closed-paragraph skip active? (data flag AND
	 * not turned off by the SELFCLOSEP_OFF env toggle).
	 *
	 * @param {Object} [rules] - Input_Doc_Rules.json (defaults to DataService)
	 * @returns {boolean}
	 */
	static #selfClosedSkipOn(rules = null) {
		if (typeof process !== "undefined" && process.env && process.env.SELFCLOSEP_OFF) return false;
		const r = rules ?? ((typeof DataService !== "undefined") ? DataService.Data?.InputDocRules : null);
		return (r?.paragraph?.self_closed_skip?.enabled ?? true) !== false;
	};

	/**
	 * THE TAB-ALIGNED LINES ARE A TABLE. GER1002 lesson 3 types three lines «der Berg ⇥ Die Burg Plesse liegt auf einem Berg. ⇥ ⇥ ⇥»:
	 * a label, a tab, a sentence, then the tab stops Word keeps for the columns; the published page builds them as one two-column
	 * table, the red German word in each sentence («auf», «In», «Hinter») printed red and bold. Read as paragraphs, the red word was
	 * taken for a writer's note — dropped, and each line split in two. A run of top-level paragraphs (at least min_rows) that each
	 * hold a tab between a label and a sentence, the first ending in start_trailing_tabs tabs or more and the rest in
	 * continue_trailing_tabs or more, is built as a Word table (one row a line: the words before the first tab, the words after it)
	 * and read by the table reader; a red run in those lines is lesson text, carried as the red_word_template markup through the
	 * equation registry's placeholder. Measured on the pool's Word files: GER1002 is the only module that types the form.
	 * Data Input_Doc_Rules.paragraph.tab_run_table {min_rows, start_trailing_tabs, continue_trailing_tabs, red_word_template};
	 * env TABRUNTABLE_OFF. Returns { block, end } or null.
	 */
	static #tabRunTable(body, at, rels, page, rules, numFormats) {
		const c = rules?.paragraph?.tab_run_table;
		if (!c || c.enabled === false) return null;
		const firstOn = !(typeof process !== "undefined" && process.env && process.env[c.env ?? "TABRUNTABLE_OFF"]);   // the trailing-tab form; the box form has its own switch
		const redHex = (rules.red_runs?.red_hex_values ?? []).map((h) => String(h).toLowerCase());
		const runsOf = (px) => [...px.matchAll(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g)].map((m) => m[0]);
		// a tab is a Word tab mark or a tab character inside the text (a text box's lines carry them as characters)
		const toks = (run) => [...run.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>/g)].flatMap((m) => (m[1] !== undefined
			? m[1].split("\t").flatMap((t, i) => (i ? [{ tab: true }, { t }] : [{ t }])) : [{ tab: true }]));
		// the line's shape: its trailing tab count, and whether a tab stands between words before and after it
		const shape = (px) => {
			const T = runsOf(px).flatMap(toks);
			let i = T.length - 1;
			let trail = 0;
			while (i >= 0 && (T[i].tab || !String(T[i].t ?? "").trim())) { if (T[i].tab) trail++; i--; }
			const k = T.slice(0, i + 1).findIndex((x) => x.tab);
			if (k < 0) return null;
			const before = T.slice(0, k).map((x) => x.t ?? "").join("").trim();
			const after = T.slice(k + 1, i + 1).map((x) => x.t ?? "").join("").trim();
			return before && after ? { trail } : null;
		};
		// THE SECOND FORM — COLUMNS TYPED IN A TEXT BOX. GER1002 lesson 7 types, in a text box, «1st idea ⇥⇥⇥ 2nd idea ⇥ 3rd idea ⇥⇥ 4th
		// idea …» then three sentences cut into the same four columns by runs of tabs («Ich ⇥⇥⇥⇥ habe ⇥⇥⇥ zwei Betten ⇥⇥ in meinem
		// Zimmer.»); the published page builds a four-column table, the first line its heading row. Lines typed outside a text box in
		// that shape are word grids, drag activities and lists on their published pages (AGH1004, CHFUN05, ENGJ302, GEFUN01, HES1006,
		// JPN1004, OSAI301), so the form is read only on the lift's marked text-box lines: at least box_columns.min_rows lines in a row,
		// each cut by tab runs into the same number (at least min_columns) of non-empty columns. A red run there is plain lesson text
		// (box_columns.red_word_template; the published heading prints «2nd idea» plain). Data paragraph.tab_run_table.box_columns;
		// env TABBOXCOLS_OFF.
		// THE THIRD FORM — A LABEL AND A SENTENCE IN A TEXT BOX: «… steht ⇥ zwischen dem Schrank und der Lampe.» (GER1002 lesson 6), two columns
		// a line, the first opened by label_pattern; a red word there is printed red and bold, as published (box_pairs; env TABBOXPAIRS_OFF).
		const boxForm = (bc) => {
			if (!bc || bc.enabled === false || (typeof process !== "undefined" && process.env && process.env[bc.env])) return null;
			const labelRe = bc.label_pattern ? new RegExp(bc.label_pattern, "u") : null;
			const colsOf = (px) => {
				const out = [[]];
				let pendingTab = false, gap = false;   // gap: a run of spaces alone, between two words of one column
				for (const run of runsOf(px)) {
					const rPr = run.match(/<w:rPr>[\s\S]*?<\/w:rPr>/)?.[0] ?? "";
					const red = redHex.includes(rPr.match(/<w:color w:val="([0-9A-Fa-f]{6})"/)?.[1]?.toLowerCase());
					for (const tk of toks(run)) {
						if (tk.tab) { pendingTab = true; continue; }
						if (!tk.t.trim()) { gap = !!bc.keep_spaces && !!tk.t; continue; }
						if (pendingTab && out[out.length - 1].length) out.push([]);
						out[out.length - 1].push({ t: (gap && !pendingTab ? " " : "") + tk.t, rPr, red });
						pendingTab = gap = false;
					}
				}
				return out.filter((cell) => cell.length);
			};
			const rowsC = [];
			let curB = at, n = 0;
			while (curB < body.length && body.startsWith("<w:p w:pfTxbx=\"1\"", curB)) {
				const end = this.#findClose(body, curB, "w:p");
				const cl = colsOf(body.slice(curB, end));
				if (cl.length < (bc.min_columns ?? 3) || cl.length > (bc.max_columns ?? Infinity) || (n && cl.length !== n)) break;
				if (labelRe && !labelRe.test(cl[0].map((x) => x.t).join("").trim())) break;
				n = cl.length;
				rowsC.push({ cl, pPr: body.slice(curB, end).match(/<w:pPr>[\s\S]*?<\/w:pPr>/)?.[0] ?? "" });
				curB = end;
				while (curB < body.length && /\s/.test(body[curB])) curB++;
			}
			if (rowsC.length >= (bc.min_rows ?? 3)) {
				const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
				const tplB = bc.red_word_template ?? "{text}";
				const xml = "<w:tbl>" + rowsC.map(({ cl, pPr }) => "<w:tr>" + cl.map((cell) => {
					const rs = cell.map((x, i) => {
						const t = i === 0 ? x.t.replace(/^\s+/, "") : x.t;
						if (x.red && tplB !== "{text}") {
							const id = DocxExtractor.MathRegister(Utils.FillTemplate(tplB, { text: esc(t.trim()) }));
							return `<w:r><w:t xml:space="preserve">${t.match(/^\s*/)[0]}${DocxExtractor.MathSentinel(id)}${t.match(/\s*$/)[0]}</w:t></w:r>`;
						}
						return `<w:r>${x.rPr.replace(/<w:color [^>]*\/>/g, "")}<w:t xml:space="preserve">${t}</w:t></w:r>`;
					}).join("");
					return `<w:tc><w:p>${pPr}${rs}</w:p></w:tc>`;
				}).join("") + "</w:tr>").join("") + "</w:tbl>";
				const block = this.#parseTable(xml, rels, page, rules, numFormats);
				if (bc.first_row_data) block.firstRowData = true;
				return { block, end: curB };
			}
			return null;
		};
		if (DocxExtractor.#txbxMark && body.startsWith("<w:p w:pfTxbx=\"1\"", at)) {
			const hit = boxForm(c.box_columns) ?? boxForm(c.box_pairs);
			if (hit) return hit;
		}
		if (!firstOn) return null;
		const lines = [];
		let cur = at;
		while (cur < body.length && (body.startsWith("<w:p ", cur) || body.startsWith("<w:p>", cur))) {
			const gt = body.indexOf(">", cur);
			if (gt > 0 && body[gt - 1] === "/") break;   // a self-closed empty paragraph ends the run
			const end = this.#findClose(body, cur, "w:p");
			const px = body.slice(cur, end);
			const sh = shape(px);
			if (!sh || sh.trail < (lines.length ? (c.continue_trailing_tabs ?? 1) : (c.start_trailing_tabs ?? 2))) break;
			lines.push(px);
			cur = end;
			while (cur < body.length && /\s/.test(body[cur])) cur++;
		}
		if (lines.length < (c.min_rows ?? 2)) return null;
		const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
		const tpl = c.red_word_template ?? "<span style=\"color:red;\"><b>{text}</b></span>";
		const rowsXml = lines.map((px) => {
			const pPr = px.match(/<w:pPr>[\s\S]*?<\/w:pPr>/)?.[0] ?? "";
			const cells = [[], []];
			let side = 0;
			for (const run of runsOf(px)) {
				const rPr = run.match(/<w:rPr>[\s\S]*?<\/w:rPr>/)?.[0] ?? "";
				const red = redHex.includes(rPr.match(/<w:color w:val="([0-9A-Fa-f]{6})"/)?.[1]?.toLowerCase());
				for (const tk of toks(run)) {
					if (tk.tab) { if (side === 0) side = 1; continue; }
					let t = tk.t;
					if (red && t.trim()) {
						const raw = t.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'");
						const lead = raw.match(/^\s*/)[0], tail = raw.match(/\s*$/)[0];
						const id = DocxExtractor.MathRegister(Utils.FillTemplate(tpl, { text: esc(raw.trim()) }));
						cells[side].push(`<w:r><w:t xml:space="preserve">${esc(lead)}${DocxExtractor.MathSentinel(id)}${esc(tail)}</w:t></w:r>`);
					} else {
						const rPrBlack = rPr.replace(/<w:color [^>]*\/>/g, "");
						cells[side].push(`<w:r>${rPrBlack}<w:t xml:space="preserve">${t}</w:t></w:r>`);
					}
				}
			}
			return "<w:tr>" + cells.map((rs) => `<w:tc><w:p>${pPr}${rs.join("")}</w:p></w:tc>`).join("") + "</w:tr>";
		}).join("");
		const block = this.#parseTable("<w:tbl>" + rowsXml + "</w:tbl>", rels, page, rules, numFormats);
		if (c.first_row_data !== false) block.firstRowData = true;   // its first line is a row of words, not column labels (as published)
		return { block, end: cur };
	}

	/** A table's own close, its inner tables' closes counted (the plain reading stops at an inner table's close). */
	static #tableTrueEnd(body, at) {
		const re = /<(\/?)w:tbl>/g;
		re.lastIndex = at;
		let depth = 0;
		for (let m; (m = re.exec(body));) { depth += m[1] ? -1 : 1; if (!depth) return re.lastIndex; }
		return -1;
	}

	/** Is the nested-table reading on? (Input_Doc_Rules.nested_tables; env NESTEDTBL_OFF) */
	static #ntOff = false;
	static #ntSplit = false;
	static #nestedTablesOn(rules = null) {
		if (this.#ntOff) return false;
		const r = rules ?? ((typeof DataService !== "undefined") ? DataService.Data?.InputDocRules : null);
		const c = r?.nested_tables;
		if (!c || c.enabled === false) return false;
		return !(typeof process !== "undefined" && process.env && process.env[c.env ?? "NESTEDTBL_OFF"]);
	};

	/**
	 * A TABLE TYPED INSIDE A TABLE CELL (Input_Doc_Rules.nested_tables; env NESTEDTBL_OFF): where the outer table's rows after
	 * the last row that holds a table start, and those rows as a table of their own (the outer table's settings, those rows,
	 * its close). Null when no cell holds a table; { at: -1 } when the last such row is the table's last.
	 *
	 * @param {string} xml - one top-level <w:tbl> … </w:tbl>, read to its own close
	 * @returns {{at: number, xml?: string}|null} at — the tail's offset in xml
	 */
	static #nestedTail(xml) {
		const trueOpen = (s, at, tag) => { const ch = s[at + tag.length + 1]; return ch === ">" || ch === " "; };
		const nextTrue = (s, from, tag) => {
			let k = s.indexOf(`<${tag}`, from);
			while (k >= 0 && !trueOpen(s, k, tag)) k = s.indexOf(`<${tag}`, k + 1);
			return k;
		};
		const firstRow = nextTrue(xml, xml.indexOf(">") + 1, "w:tr");
		if (firstRow < 0) return null;
		const close = "</w:tbl>";
		let pos = firstRow, after = -1;
		while (pos < xml.length) {
			const at = nextTrue(xml, pos, "w:tr");
			if (at < 0) break;
			const end = this.#findClose(xml, at, "w:tr");
			if (nextTrue(xml.slice(at, end), 1, "w:tbl") > 0) after = end;
			pos = end;
		}
		if (after < 0) return null;
		const rest = nextTrue(xml, after, "w:tr");
		if (rest < 0) return { at: -1 };
		return { at: rest, xml: xml.slice(0, firstRow) + xml.slice(rest, xml.length - close.length) + close };
	};

	/**
	 * Parses ONE paragraph into a paraBlock (the heart of the extractor).
	 *
	 * RUN HANDLING:
	 * - red runs (w:color in red_hex_values) merge into ONE red span,
	 *   wrapped in the corpus markers
	 * - black bold/italic runs get the markdown markers (corpus convention)
	 * - hyperlinked runs resolve their rId target into block.links
	 * - w:lastRenderedPageBreak / w:br type="page" bump the WT page counter
	 *
	 * @returns {Object} paraBlock
	 */
	static #parseParagraph(xml, rels, numFormats, page, rules) {
		// page bump BEFORE assigning: Word records the break at the start
		// of the first paragraph of the new page.
		// CAUTION (verified on OSAH401): Google-Docs exports write
		// <w:pageBreakBefore w:val="0"/> on nearly EVERY paragraph, meaning
		// "no break" — only a bare element or val="1"/"true" is a real break.
		const breaks = (xml.match(/<w:lastRenderedPageBreak\s*\/>/g) ?? []).length
			+ (xml.match(/<w:br w:type="page"\s*\/>/g) ?? []).length
			+ (xml.match(/<w:pageBreakBefore(?: w:val="(?:1|true)")?\s*\/>/g) ?? []).length;
		if (breaks > 0) page.current += breaks;

		// list detection from the paragraph properties
		let list = null;
		const numId = xml.match(/<w:numId w:val="(\d+)"/)?.[1];
		if (numId) list = numFormats.get(numId) ?? "bullet";
		// NESTING LEVEL: <w:ilvl> is Word's own list-indentation level (0 =
		// top level, 1 = indented one level, and so on). We capture it here
		// and encode it as leading 2-space indentation on the bullet/number
		// prefix text, so the list-rendering code further downstream
		// (#renderBlackText) can rebuild proper NESTED <ul>/<ol> HTML — for
		// example, a bold top-level bullet at ilvl 0 with indented sub-points
		// underneath it at ilvl 1. Stays 0 for an ordinary, non-nested list,
		// or for a paragraph that isn't a list item at all.
		const listLevel = parseInt(xml.match(/<w:ilvl w:val="(\d+)"/)?.[1] ?? "0", 10);
		// WORD'S OWN LIST NUMBER: a numbered paragraph carries the number Word shows on it
		// (its list's counter, advanced in document order), so a list the writer interrupted
		// with a sentence, an image or a note continues 3, 4 … instead of restarting at 1.
		// Every numbered paragraph advances its counter, empty or red ones included, as Word
		// counts them. Data list_numbering.word_count; env OLNUM_OFF (every item reads "1.").
		// THE KIND OF THIS LEVEL: a bulleted sub-level under a numbered list (or a numbered one under bullets) is read
		// from its own w:lvl, not the list's level 0 (list_numbering.level_format; env LISTLEVELFMT_OFF)
		if (numId) list = this.#levelKind(numFormats, numId, listLevel, rules) ?? list;
		let wordNumber = null;
		const wnc = rules.list_numbering?.word_count;
		if (list === "number" && numId !== "0" && numFormats.wordCount && wnc && wnc.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[wnc.env ?? "OLNUM_OFF"])) {
			wordNumber = this.#wordListNumber(numFormats.wordCount, numId, listLevel);
		}

		const links = [];
		// pieces: [{ text, red, bold, italic }] in order — grouped later
		const pieces = [];
		const picsHere = [];   // the writer's pasted pictures in this paragraph (Input_Doc_Rules.pasted_pictures)
		// The near-red BRACKET DEPTH left open by earlier near-red runs of this
		// paragraph — a bracket-less near-red run INSIDE an open tag (Word split the tag
		// across runs) stays red, exactly as a standard-red run would; a black run with
		// real text ends the context (as in HIS1002).
		let nearOpen = 0;

		// hyperlink spans first: record target + remember their range so
		// runs inside know their link. We process by replacing hyperlink
		// wrappers with their inner runs, tagging them.
		// Simplest robust approach: walk all runs in order; track whether
		// the run sits inside a w:hyperlink by pre-splitting the XML.
		// A Word EQUATION lives in an <m:oMath> BESIDE the runs, so the run walk below
		// never sees it. Each one is converted to MathML here (OmmlMathml) and replaced
		// in place by a synthetic black run carrying its registry sentinel, so the
		// equation keeps its exact position inside the paragraph's text. Data
		// Input_Doc_Rules.math; env MATHML_OFF (the equation is then dropped).
		const _mathCfg = rules.math;
		if (_mathCfg && _mathCfg.enabled !== false && xml.indexOf("<m:oMath") >= 0
			&& !(typeof process !== "undefined" && process.env && process.env[_mathCfg.env ?? "MATHML_OFF"])) {
			const conv = new OmmlMathml();
			xml = xml.replace(/<m:oMath\b[^>]*>[\s\S]*?<\/m:oMath>/g, (frag) => {
				const tree = OmmlMathml.Tree(frag);
				const el = tree.childNodes.find((k) => k.nodeType === 1 && k.localName === "oMath");
				const html = el ? conv.convert(el) : "";
				if (!html) return "";
				return "<w:r><w:t xml:space=\"preserve\">" + DocxExtractor.MathSentinel(DocxExtractor.MathRegister(html)) + "</w:t></w:r>";
			});
		}
		const segments = xml.split(/(<w:hyperlink [^>]*>|<\/w:hyperlink>)/);
		// a hyperlink whose target is no address («about:blank») reads as plain words (data hyperlink_targets.dead_target_plain;
		// env DEADHREF_OFF)
		const dtp = rules.hyperlink_targets?.dead_target_plain;
		const deadRe = dtp && dtp.enabled !== false && dtp.pattern
			&& !(typeof process !== "undefined" && process.env && process.env[dtp.env || "DEADHREF_OFF"])
			? new RegExp(dtp.pattern, "i") : null;
		let currentLink = null;
		let inHyperlink = false;   // inside any <w:hyperlink> (an anchor link has no r:id) — its runs' underline is the link's own
		for (const seg of segments) {
			const openLink = seg.match(/^<w:hyperlink ([^>]*)>$/);
			if (openLink) {
				const rId = openLink[1].match(/r:id="([^"]+)"/)?.[1];
				currentLink = rId ? (rels.get(rId) ?? null) : null;
				if (deadRe && currentLink && deadRe.test(String(currentLink))) currentLink = null;
				inHyperlink = true;
				continue;
			}
			if (seg === "</w:hyperlink>") { currentLink = null; inHyperlink = false; continue; }

			// runs inside this segment
			for (const rm of seg.matchAll(/<w:r\b[\s\S]*?<\/w:r>/g)) {
				const run = rm[0];
				// a pasted picture inside this run (a drawing's r:embed, or the older VML picture) — kept when the filter admits it
				if (rels?.pictures && (run.indexOf("<w:drawing>") >= 0 || run.indexOf("<w:pict") >= 0)) {
					const pic = this.#pastedPicture(run, rels.pictures);
					if (pic) picsHere.push(pic);
				}
				// run text: all w:t contents + tabs as spaces — PLUS soft line breaks.
				// THE SOFT LINE BREAK. When a writer presses Shift+Enter, Word stores a
				// <w:br/> INSIDE the paragraph; a w:t-only extraction would silently delete
				// it, GLUING the text on either side with no separator at all ("…ana”Through
				// perseverance…" — corrupted text). A <w:br/> WITHOUT type="page|column"
				// contributes "\n" at its own position — the truthful representation of what
				// the writer authored (a line break); the downstream machinery handles
				// multi-line text (renderBlackText emits one <p>/<li> per line — the majority
				// gold form for soft-broken paragraphs; Utils.Fold collapses \s+ so tag
				// CLASSIFICATION is unaffected). The page-break counter above reads
				// type="page" breaks separately.
				// Data: Input_Doc_Rules.paragraph.soft_break_newline   Env toggle: SOFTBR_OFF
				const softBr = rules.paragraph?.soft_break_newline !== false
					&& !(typeof process !== "undefined" && process.env && process.env.SOFTBR_OFF);
				// the writer's non-breaking hyphen is an element, not text: read as the data's char
				// (Input_Doc_Rules.paragraph.no_break_hyphen; env NBHYPHEN_OFF)
				const nbh = rules.paragraph?.no_break_hyphen;
				const nbhOn = !!nbh && nbh.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env[nbh.env ?? "NBHYPHEN_OFF"]);
				// the writer's tab is an element between the run's texts (<w:tab/>, or <w:tab /> in the spaced XML form): read as
				// a space at its own position, a run of tabs as one space; a tab before any text is the run's one leading space
				// (Input_Doc_Rules.paragraph.tab_in_place; env TABINPLACE_OFF = one leading space for the whole run, the compact
				// form only)
				const tip = rules.paragraph?.tab_in_place;
				const tipOn = !!tip && tip.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env[tip.env ?? "TABINPLACE_OFF"]);
				let text = "";
				let lastTab = false;
				for (const t of run.matchAll(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>|<w:br(?:\s+[^>]*)?\/>|<w:noBreakHyphen\s*\/>|<w:tab\s*\/>/g)) {
					if (t[0].startsWith("<w:tab")) {
						if (tipOn && !lastTab && !/[ \n]$/.test(text)) text += " ";
						lastTab = true;
						continue;
					}
					lastTab = false;
					if (t[0].startsWith("<w:br")) {
						if (softBr && !/w:type="(?:page|column)"/.test(t[0])) text += "\n";
					} else if (t[0].startsWith("<w:noBreakHyphen")) {
						if (nbhOn) text += nbh.char ?? "-";
					} else text += this.#decodeXml(t[1]);
				}
				if (!tipOn && /<w:tab\/>/.test(run)) text = ` ${text}`;
				// INVISIBLE-WHITESPACE NORMALISE (table cells arrive through this same
				// paragraph walk). A writer's Word file carries invisible characters that were
				// never intended as page content: the NON-BREAKING SPACE U+00A0
				// (autocorrect/paste residue, which the gold library effectively never ships)
				// becomes a plain space, and the ZERO-WIDTH characters U+200B/U+200C/U+200D/
				// U+FEFF are deleted. GRANULARITY SAFETY: an NBSP-only run stays a non-empty
				// whitespace piece (trim()/Fold treat U+00A0 as whitespace before AND after),
				// so red-span merging is untouched; a run the zero-width strip empties drops
				// out like an always-empty run. Tag classification is inert by construction
				// (Utils.Fold collapses \s+, which already matches U+00A0).
				// Data: Input_Doc_Rules.text_normalise.
				// Env toggle: NBSP_OFF (turns the whole normalisation off).
				const tn = rules.text_normalise;
				if (tn && tn.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env.NBSP_OFF)) {
					if (tn.nbsp_to_space !== false) text = text.replace(/\u00A0/g, " ");
					if (tn.strip_zero_width !== false) text = text.replace(/[\u200B\u200C\u200D\uFEFF]/g, "");
					// a dead Word field instruction exported as text (\u00ABHYPERLINK "<url>" from \u2026\u00BB) is no content: replaced by its
					// own address, an empty one by nothing (text_normalise.dead_field_codes; env FIELDCODE_OFF)
					const dfc = tn.dead_field_codes;
					if (dfc && dfc.enabled !== false && dfc.pattern
						&& !(typeof process !== "undefined" && process.env && process.env[dfc.env ?? "FIELDCODE_OFF"])) {
						text = text.replace(new RegExp(dfc.pattern, "g"), (m, addr) => (addr && addr.trim()
							? String(dfc.replacement ?? "$1 ").replace("$1", addr.trim()) : ""));
					}
				}
				if (!text) continue;

				const color = run.match(/<w:color w:val="([0-9A-Fa-f]{6})"/)?.[1]?.toLowerCase();
				// THE NEAR-RED TAG RUN. A run whose colour is on red_hex_values is scanned for
				// tags, but some writers' red is ed0000 (the HIS NCEA1 writer), fa0000
				// (ENGFUN02) or Word's standard "Dark Red" c00000 (OS* / CED / ARFUN /
				// TEFUN), which would ship "[H3] Using browser controls…" as a literal
				// paragraph. A run in the hue band (r >= min_r, g <= max_g, b <= max_b)
				// counts as red ONLY when it carries a bracket (require_bracket): c00000 is
				// ALSO used for content ("+ 5 = 9", "tone", "pace"), and a blanket rule would
				// strip it as an instruction. Strictly additive — a run on the exact list is
				// red as always and a bracket-less run is unaffected. The exact list stays
				// primary.
				// Data: Input_Doc_Rules.red_runs.near_red_tag_runs   Env toggle: NEARRED_OFF
				const nr = rules.red_runs.near_red_tag_runs;
				const nearRedOn = nr && nr.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env.NEARRED_OFF);
				const listRed = rules.red_runs.red_hex_values.includes(color);
				const nearRed = !listRed && nearRedOn && !!color && this.#nearRed(color, nr)
					&& (!nr.require_bracket || nearOpen > 0 || /[\[\]]/.test(text));
				// THE HYPERLINKED MEDIA TAG. The BLL phonics writers type "[audio 1]" AS A
				// HYPERLINK to the sound file (the run is the hyperlink blue or black), so it
				// would never count as red and would ship as literal text.
				// A run inside a w:hyperlink whose bracket OPENS with a data-listed media head word
				// counts as red. Fenced to the head list because the same writers hyperlink every
				// WORD of a phonics word list ("[scissors]" -> its sound) — content, never a tag.
				// Data: Input_Doc_Rules.red_runs.hyperlinked_tag_runs   Env toggle: HYPERTAG_OFF
				const ht = rules.red_runs.hyperlinked_tag_runs;
				const hyperTagOn = ht && ht.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env.HYPERTAG_OFF);
				// The link TARGET must be a media-file carrier (data link_target_match —
				// the drive / sharepoint / istock / youtube hosts or a media file extension); a
				// curriculum resource PAGE (BLL262's tahurangi School-Journal link) is a reference
				// to the resource, never the media file, and stays the black link line.
				const hyperTarget = !currentLink || !ht?.link_target_match
					|| new RegExp(ht.link_target_match, "i").test(String(currentLink));
				const hyperRed = !listRed && !nearRed && hyperTagOn && !!currentLink && hyperTarget
					&& (nearOpen > 0 || this.#hyperlinkedTagHead(text, ht.head_words || [], ht.exclude_words || []));
				const red = listRed || nearRed || hyperRed;
				if (nearRed || hyperRed) nearOpen = Math.max(0, nearOpen + (text.match(/\[/g) || []).length - (text.match(/\]/g) || []).length);
				else if (!listRed && text.trim()) nearOpen = 0;
				// <w:b/> means bold on; <w:b w:val="0"/> means explicitly off.
				// THE ELEMENT IN EITHER XML FORM. Desktop Word writes <w:b/>; another serialiser writes the same
				// element with a space before the closing slash (<w:b />, <w:b w:val="1" />) and may spell the
				// on-value "on". A test for the compact form alone reads such a document as having no bold and
				// no italic at all, so every styled run of the writer's ships plain.
				// Data: Input_Doc_Rules.formatting_markers.run_toggle_forms   Env toggle: SPACEDXML_OFF
				const _rt = rules.formatting_markers?.run_toggle_forms;
				const _rtOn = !!_rt && _rt.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env[_rt.env || "SPACEDXML_OFF"]);
				const _rtKey = _rtOn ? (_rt.on_values ?? ["1", "true", "on"]).join("|") : "";
				const _rtRx = (this._runToggleRx ??= {})[_rtKey] ??= {
					b: _rtOn ? new RegExp(`<w:b(?: w:val="(?:${_rtKey})")?\\s*/>`) : /<w:b\/>|<w:b w:val="(?:1|true)"\/>/,
					i: _rtOn ? new RegExp(`<w:i(?: w:val="(?:${_rtKey})")?\\s*/>`) : /<w:i\/>|<w:i w:val="(?:1|true)"\/>/,
				};
				const bold = _rtRx.b.test(run);
				const italic = _rtRx.i.test(run);

				// ANSWER MARKS. A writer marks a quiz's correct answer with a yellow
				// HIGHLIGHTER (<w:highlight>) or with GREEN text (00b050 — the writer's answer
				// green; the template's guidance green 316757 stays ignored). The mark is
				// recorded on a SIDE-CHANNEL (block.marks below) and NEVER touches the
				// serialised text, so red-span granularity and every downstream byte are
				// unaffected by construction. A consumer must bring its own fence (the
				// dropDown reading needs the writer's own "Correct answers highlighted / in
				// green" announcement).
				// Data: Input_Doc_Rules.answer_marks   Env toggle: ANSMARK_OFF
				const am = rules.answer_marks;
				const amOn = am && am.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env.ANSMARK_OFF);
				let mark = null, markColor = null;
				if (amOn) {
					const hl = run.match(/<w:highlight w:val="([^"]+)"/)?.[1];
					if (hl && !(am.exclude_highlight_values ?? ["none", "white"]).includes(hl)) { mark = "hl"; markColor = hl; }
					else if ((am.green_hex_values ?? ["00b050"]).includes(color)) mark = "green";
					else if ((am.dark_red?.enabled ?? false) && numFormats?.inCell && am.dark_red.hex_values.includes(color) && !(typeof process !== "undefined" && process.env && process.env[am.dark_red.env ?? "DROPASKED_OFF"])) { mark = "tint"; markColor = color; }
				}

				// THE WRITER'S SUPERSCRIPT AND SUBSCRIPT: the run's <w:vertAlign w:val="superscript|subscript"/> rides on
				// the piece; the black-run serialiser below wraps it in the U+E020…U+E023 sentinels and DocxExtractor.VertReplace
				// turns them into <sup> / <sub> at the very end (PageAssembler). Data Input_Doc_Rules.formatting_markers.vert_align;
				// env VERTALIGN_OFF (the piece carries no key).
				const _va = rules.formatting_markers?.vert_align;
				const vert = (_va && _va.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[_va.env || "VERTALIGN_OFF"]))
					? (run.match(/<w:vertAlign w:val="(superscript|subscript)"\s*\/>/)?.[1] ?? null) : null;

				// THE WRITER'S UNDERLINE: the run's direct <w:u w:val="…"/> (any value but none) rides on a black piece — never a
				// hyperlink's own underline (a run inside a <w:hyperlink>, or one whose character style is on link_styles). The
				// paragraph guard below keeps only an in-sentence piece; the black-run serialiser wraps it in the U+E024 … U+E025
				// sentinels and DocxExtractor.UnderReplace makes it <u> at the very end (PageAssembler). Data
				// Input_Doc_Rules.formatting_markers.underline; env UNDERLINE_OFF (the piece carries no key).
				const _ul = rules.formatting_markers?.underline;
				const _uTag = (_ul && _ul.enabled !== false && !inHyperlink && !red
					&& !(typeof process !== "undefined" && process.env && process.env[_ul.env || "UNDERLINE_OFF"]))
					? (run.match(/<w:u(?:\s[^>]*)?\/>/)?.[0] ?? null) : null;
				const under = !!_uTag && (_uTag.match(/w:val="([^"]+)"/)?.[1] ?? "single") !== "none"
					&& !(_ul.link_styles ?? ["Hyperlink"]).includes(run.match(/<w:rStyle w:val="([^"]+)"/)?.[1] ?? "");

				// a BARE run holding only the non-breaking hyphen (no formatting of its own — the serialiser that writes
				// <w:r><w:noBreakHyphen /></w:r>) belongs to the word around it: it joins the run before it, red or bold
				// as that run is, instead of cutting a red span in three (no_break_hyphen; env NBHYPHEN_OFF)
				if (nbhOn && pieces.length && !/<w:rPr\b/.test(run) && /<w:noBreakHyphen\s*\/>/.test(run) && text === (nbh.char ?? "-")) {
					pieces[pieces.length - 1].text += text;
					continue;
				}
				if (currentLink) {
					// the next piece of the same link, with only spaces between, is one link: its words are matched together
					// (paragraph.join_link_runs; env LINKRUNJOIN_OFF)
					const jl = rules.paragraph?.join_link_runs;
					const last = links[links.length - 1];
					const between = last && last.target === currentLink && last._to !== undefined
						? pieces.slice(last._to).map((p) => p.text).join("") : null;
					const entry = { text, target: currentLink };
					Object.defineProperty(entry, "_to", { value: pieces.length + 1, writable: true, enumerable: false });
					Object.defineProperty(entry, "_fmt", { value: `${!!bold}${!!italic}`, enumerable: false });
					if (between !== null && !between.trim() && jl && jl.enabled !== false
						&& !(typeof process !== "undefined" && process.env && process.env[jl.env ?? "LINKRUNJOIN_OFF"]))
						Object.defineProperty(entry, "_gap", { value: between, enumerable: false });
					links.push(entry);
				}
				pieces.push(vert ? { text, red, bold, italic, mark, markColor, hyper: hyperRed, vert } : { text, red, bold, italic, mark, markColor, hyper: hyperRed });
				if (under) pieces[pieces.length - 1].under = true;
				// every colour of the writer's own, text or highlighter, rides beside the words (Input_Doc_Rules.answer_marks.own_colours; env COLOURKEY_OFF)
				if (amOn && am.own_colours?.enabled && (!red || mark === "hl") && !(typeof process !== "undefined" && process.env && process.env[am.own_colours.env])) {
					const own = markColor && mark === "hl" ? "hl:" + markColor : color && !new RegExp(am.own_colours.not_a_mark).test(color) && ((v) => Math.max(...v) - Math.min(...v) >= am.own_colours.min_spread)([0, 2, 4].map((i) => parseInt(color.slice(i, i + 2), 16))) ? color : null;
					if (own) pieces[pieces.length - 1].own = own;
				}
			}
		}

		// a link broken into word and punctuation pieces («ENFUN09» «–» «Writing process») is one link: a piece that is only
		// punctuation would be matched to another link's same mark (paragraph.join_link_runs; env LINKRUNJOIN_OFF)
		for (let end = links.length - 1; end >= 2; end--) {
			let start = end;
			while (start > 0 && links[start]._gap !== undefined) start--;
			const chain = links.slice(start, end + 1);
			const mark = (l) => !!l.text.trim() && !/[\p{L}\p{N}]/u.test(l.text);
			// pieces formatted differently stay apart: their words cannot be matched across a bold or italic edge
			if (chain.length >= 3 && chain.slice(1, -1).some(mark) && chain.every((l) => l._fmt === chain[0]._fmt))
				links.splice(start, chain.length, { text: chain.map((l, j) => (j ? l._gap : "") + l.text).join(""), target: chain[0].target });
			end = start;
		}

		// THE BRACKET SPLIT ACROSS COLOURS. A writer sometimes types a tag's opening "[" in BLACK and the rest red
		// ("Give it a try! Balance exploration [" + red "insert item#80: images]" — ARFUN04 3L), or closes a red "[Video…"
		// with a BLACK "]" ("] Waiata - You tube" — TRR114): the tag parser then sees a broken bracket and the black bracket
		// would ship as learner text. The lone bracket goes back to the red
		// run it belongs to: a black run ENDING in "[" hands it to the red run that follows when that red text holds more "]"
		// than "["; a black run STARTING with "]" hands it to the red run before it when that red text holds more "[" than
		// "]". Data Input_Doc_Rules.json red_runs.bracket_donation; env BRACKETDONATE_OFF.
		const _bd = rules.red_runs?.bracket_donation;
		if (_bd && _bd.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[_bd.env ?? "BRACKETDONATE_OFF"])) {
			const cnt = (s, ch) => (String(s).match(ch === "[" ? /\[/g : /\]/g) || []).length;
			const redRunText = (from, dir) => {
				let t = "";
				for (let k = from; k >= 0 && k < pieces.length && pieces[k].red; k += dir) t = dir > 0 ? t + pieces[k].text : pieces[k].text + t;
				return t;
			};
			for (let k = 0; k < pieces.length; k++) {
				const p = pieces[k];
				if (p.red) continue;
				const endOpen = /\[\s*$/.exec(p.text);
				if (endOpen && k + 1 < pieces.length && pieces[k + 1].red) {
					const rt = redRunText(k + 1, 1);
					if (cnt(rt, "]") > cnt(rt, "[")) {
						p.text = p.text.slice(0, endOpen.index);
						pieces[k + 1].text = "[" + pieces[k + 1].text.replace(/^\s+/, "");
					}
				}
				const startClose = /^\s*\]/.exec(p.text);
				if (startClose && k > 0 && pieces[k - 1].red) {
					const rt = redRunText(k - 1, -1);
					if (cnt(rt, "[") > cnt(rt, "]")) {
						pieces[k - 1].text = pieces[k - 1].text.replace(/\s+$/, "") + "]";
						p.text = p.text.slice(startClose[0].length);
					}
				}
			}
			// A PICTURE TAG TYPED ROUND ITS ADDRESS: red «[Image RHS: iStock:» + the black address + red «]» (PWY1005 ×64, HIS1002): the
			// close goes back to the tag's own red run, so the address follows a whole tag as everywhere else. Data
			// red_runs.bracket_donation.round_address {tag_pattern, address_pattern}; env PICSLOT_OFF.
			const _ra = _bd.round_address;
			if (_ra && _ra.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[_ra.env ?? "PICSLOT_OFF"])) {
				const tagRe = new RegExp(_ra.tag_pattern, "i"), adRe = new RegExp(_ra.address_pattern, "i");
				for (let k = 0; k < pieces.length; k++) {
					if (!pieces[k].red || !tagRe.test(pieces[k].text)) continue;
					let j = k + 1, black = "";
					while (j < pieces.length && !pieces[j].red) black += pieces[j++].text;
					if (j >= pieces.length || !adRe.test(black) || !/^\s*\]/.test(pieces[j].text)) continue;
					pieces[k].text = pieces[k].text.replace(/[\s:]*$/, "") + "] ";
					// what follows the close never runs into the address («…film» + «An **expectation**»)
					pieces[j].text = pieces[j].text.replace(/^\s*\]/, "");
					if (!pieces[j].text.trim()) pieces[j] = { ...pieces[j], text: pieces[j].text.includes("\n") ? "\n" : " ", red: false };
				}
			}
			// THE BRACKET BRIDGE. A tag the writer opened in BLACK whose red word carries no bracket and whose "]"
			// lies LATER in the paragraph ("Te Whatu Ora [" + red "Hover" + " – Health New Zealand.]", HPFUN301; "features ["
			// + red "hovertrigger:" + definition + red "]", ENFUN02): the donation above needs the close inside the red run, so
			// the black "[" would stay learner text and the paragraph break there. The scanner's split-bracket form is red "[word" +
			// black DEFINITION + red "]" (XDLS502 "[hover" hapori "]" already renders as an infoTrigger); rebuild it: the "["
			// goes to the red word, and a BLACK closing "]" (found by walking forward ≤ max_chars, no line break) becomes its
			// own red piece. No close found → nothing moves. Data red_runs.bracket_donation.bridge {max_chars}; env
			// BRACKETBRIDGE_OFF.
			const _br = _bd.bridge;
			if (_br && _br.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[_br.env ?? "BRACKETBRIDGE_OFF"])) {
				const maxC = _br.max_chars ?? 160;
				for (let k = 0; k + 1 < pieces.length; k++) {
					const p = pieces[k];
					if (p.red || !/\[\s*$/.test(p.text) || !pieces[k + 1].red) continue;
					const rt = redRunText(k + 1, 1);
					if (cnt(rt, "[") || cnt(rt, "]")) continue;
					let used = 0, endPiece = -1, endAt = -1;
					for (let j = k + 1; j < pieces.length && endPiece < 0; j++) {
						const s = pieces[j].text;
						for (let q = 0; q < s.length; q++) {
							const ch = s[q];
							if (ch === "\n" || ch === "[" || ++used > maxC) { j = pieces.length; break; }
							if (ch === "]") { endPiece = j; endAt = q; break; }
						}
					}
					if (endPiece < 0) continue;
					p.text = p.text.replace(/\[\s*$/, "");
					pieces[k + 1].text = "[" + pieces[k + 1].text.replace(/^\s+/, "");
					const e = pieces[endPiece];
					if (!e.red) {
						const before = e.text.slice(0, endAt), after = e.text.slice(endAt + 1);
						pieces.splice(endPiece, 1, ...[{ ...e, text: before }, { ...e, text: "]", red: true }, { ...e, text: after }].filter((x) => x.text !== "" || x.red));
					}
					k = endPiece;
				}
			}
		}

		// THE WRITER'S «[math]» REQUEST IS A TYPESET NUMBER SENTENCE. MXDI210 types a red «[math]» before each number sentence
		// («🔴[math]🔴 89 – 69 = 2 x 10», «[math] 320 − ___ = 150», «the equals ([math] =) sign»); the published pages set every one as
		// MathML (141 of them: numbers as <mn>, the signs + − × ÷ < > = and the «___» blank as <mo>). The tag was printed as a
		// Writers Note, or leaked into a table cell as «[math]». The number sentence typed straight after the tag (numbers, signs,
		// blanks; it stops at the first other character) is built as that MathML through the equation registry, and the tag is
		// taken out of the red piece (any other tag in it, «[Front]», stays). Data red_runs.math_request {marker_pattern,
		// number_pattern, operators, wrapper}; env MATHREQ_OFF.
		{
			const _mr = rules.red_runs?.math_request;
			if (_mr && _mr.enabled !== false && pieces.length > 1 && pieces.some((x) => x.red && /\[\s*math\s*\]/i.test(x.text))
				&& !(typeof process !== "undefined" && process.env && process.env[_mr.env ?? "MATHREQ_OFF"])) {
				const mk = new RegExp(_mr.marker_pattern ?? "\\[\\s*math\\s*\\]", "i");
				const ops = _mr.operators ?? {};
				const opChars = Object.keys(ops).filter((o) => !/^_+$/.test(o) && o !== "x").map((o) => o.replace(/[\\\]^-]/g, "\\$&")).join("");
				const tokRe = new RegExp(`^(\\s*)(${_mr.number_pattern ?? "\\d+"}|[${opChars}]|x(?=\\s*[\\d_])|_{2,})`, "u");
				for (let k = 0; k < pieces.length; k++) {
					if (!pieces[k].red || !mk.test(pieces[k].text)) continue;
					// the black text after the tag (past any blank red spacing), up to the next red piece
					let st = k + 1;
					while (st < pieces.length && pieces[st].red && !pieces[st].text.trim()) st++;
					let j = st, black = "";
					while (j < pieces.length && !pieces[j].red) { black += pieces[j].text; j++; }
					let rest = black, used = 0, toks = [];
					for (;;) {
						const m = tokRe.exec(rest);
						if (!m) break;
						toks.push(m[2]); used += m[0].length; rest = rest.slice(m[0].length);
					}
					if (!toks.length) continue;
					const build = (ts) => Utils.FillTemplate(_mr.wrapper ?? "<math>{inner}</math>", {
						inner: ts.map((t) => /^\d/.test(t) ? `<mn>${t}</mn>` : `<mo>${ops[/^_+$/.test(t) ? "___" : t] ?? t}</mo>`).join("") });
					// A LIST OF SIGNS («using >, <, and =»): each sign after the first, behind a comma or «and» / «or», is its own
					// maths, as published (MXDI210_3_0); only when the tag's own sentence is one sign
					const out = [DocxExtractor.MathSentinel(DocxExtractor.MathRegister(build(toks)))];
					if (toks.length === 1 && !/^\d/.test(toks[0]) && _mr.sign_list_separator) {
						const sepRe = new RegExp(`^(${_mr.sign_list_separator})([${opChars}])(?![\\d${opChars}])`, "u");
						for (;;) {
							const m = sepRe.exec(rest);
							if (!m) break;
							out.push(m[1], DocxExtractor.MathSentinel(DocxExtractor.MathRegister(build([m[2]]))));
							used += m[0].length; rest = rest.slice(m[0].length);
						}
					}
					// take the used characters (and the spaces before the first token) out of the black pieces
					let left = used;
					for (let q = st; q < j && left > 0; q++) {
						const n = Math.min(left, pieces[q].text.length);
						pieces[q] = { ...pieces[q], text: pieces[q].text.slice(n) };
						left -= n;
					}
					// a word typed straight before the tag keeps one space from the number when the tag's own red run holds one
					// (math_request.word_gap; env MATHWORDGAP_OFF)
					const wg = _mr.word_gap;
					const before = pieces.slice(0, k).reverse().find((x) => x.text !== "");
					if (wg && wg.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[wg.env ?? "MATHWORDGAP_OFF"])
						&& before && !before.red && new RegExp(wg.after_pattern, "u").test(before.text) && /\s/.test(pieces[k].text.replace(mk, ""))) out.unshift(" ");
					const tag = pieces[k].text.replace(mk, "");
					pieces[k] = { ...pieces[k], text: tag.trim() ? tag : "" };
					pieces.splice(st, 0, ...out.map((t) => ({ text: t, red: false })));
					k = st + out.length - 1;
				}
				for (let q = pieces.length - 1; q >= 0; q--) if (pieces[q].text === "" && !pieces[q].link) pieces.splice(q, 1);
			}
		}

		// THE DROPBOX TAG BEFORE AN ACTIVITY NUMBER OPENS THAT ACTIVITY. CHNO901 opens six tasks as red «[dropbox]» then black
		// «1GHanzi Practice» (the activity number run into its title); the published page opens a dropbox activity box numbered 1G
		// headed «Hanzi Practice». A bare «[dropbox]» reads as the dropdown widget (no widget is there), so no box was opened. The
		// paragraph whose first red piece is only the dropbox tag and whose black text opens with an activity number (digits and
		// one capital letter) becomes the activity opener «[activity_tag] 1G Hanzi Practice»; a «[dropbox]» before an upload note
		// or a button (CEDR101, ENGC401, HPRE203, TEDC402) has no number after it and is left as it is. A BOLD number («**1F****Lesson one
		// task**», FRNO901, FRNO902) is the form the dropbox opener already builds, so it is left to it (plain_number_only).
		// Data red_runs.dropbox_numbered_activity {bracket_pattern, number_pattern, activity_tag}; env DBXNUMACT_OFF.
		{
			const _dn = rules.red_runs?.dropbox_numbered_activity;
			if (_dn && _dn.enabled !== false && pieces.length > 1 && pieces[0].red
				&& !(typeof process !== "undefined" && process.env && process.env[_dn.env ?? "DBXNUMACT_OFF"])
				&& new RegExp(_dn.bracket_pattern, "iu").test(pieces[0].text.trim())) {
				let st = 1;
				while (st < pieces.length && pieces[st].red && !pieces[st].text.trim()) st++;
				const blackAll = pieces.slice(st).map((x) => (x.red && x.text.trim() ? "\u0000" : x.text)).join("");
				const m = new RegExp(_dn.number_pattern, "u").exec(blackAll);
				if (st < pieces.length && !pieces[st].red && m && blackAll.indexOf("\u0000") < 0
					&& !(_dn.plain_number_only !== false && pieces[st].bold)) {
					const title = blackAll.slice(m[0].length).trim();
					pieces[0] = { ...pieces[0], text: Utils.FillTemplate(_dn.opener ?? "[{tag}] ", { tag: _dn.activity_tag ?? "Activity" }) };
					pieces.splice(st, pieces.length - st, { ...pieces[st], text: m[1] + (title ? " " + title : "") });
				}
			}
		}

		// A WRITER'S LABEL TYPED IN RED WITHOUT ITS BRACKETS IS ITS TAG. «🔴Hoa ako Note (Supervisor note in other contexts):🔴 Content
		// has been chosen …» (XFUN01) opens the paragraph with the label of a supervisor note but no «[…]», so it was printed as the
		// writer's red note and the text as lesson text; the published page builds it as a supervisor box («Supervisor note»). A
		// paragraph whose FIRST piece is red, holds no bracket and matches one of the data's labels becomes that label's tag.
		// Data red_runs.bare_label_tags {labels: [{pattern, tag}]}; env BARELABELTAG_OFF.
		{
			const _bl = rules.red_runs?.bare_label_tags;
			if (_bl && _bl.enabled !== false && pieces.length > 1 && pieces[0].red
				&& !(typeof process !== "undefined" && process.env && process.env[_bl.env ?? "BARELABELTAG_OFF"])) {
				const t0 = String(pieces[0].text ?? "").trim();
				const hit = !/[\[\]]/.test(t0) && (_bl.labels ?? []).find((x) => new RegExp(x.pattern, "iu").test(t0));
				if (hit && pieces.slice(1).some((x) => !x.red && String(x.text).trim())) pieces[0] = { ...pieces[0], text: `[${hit.tag}] ` };
			}
			// the same for a bracketed label: a box whose own words speak to supervisors, a learning partner note
			// (bare_label_tags.bracketed; env SUPALERT_OFF)
			const _br = _bl?.bracketed;
			if (_br && _br.enabled !== false && pieces.length > 1 && pieces[0].red
				&& !(typeof process !== "undefined" && process.env && process.env[_br.env ?? "SUPALERT_OFF"])) {
				let st = 0, lab = "";
				while (st < pieces.length && (pieces[st].red || !String(pieces[st].text ?? "").trim())) { lab += pieces[st].text ?? ""; st++; }
				lab = lab.replace(/\s+/g, " ").trim();
				const words = pieces.slice(st).map((x) => (x.red ? "" : String(x.text ?? ""))).join("").trim();
				const hit = lab && words && (_br.labels ?? []).find((x) => new RegExp(x.pattern, "iu").test(lab) && (!x.words || new RegExp(x.words, "iu").test(words)));
				if (hit) pieces.splice(0, st, { ...pieces[0], text: `[${hit.tag}] ` });
			}
		}

		// THE HOVER WORD TYPED BEFORE ITS MARKER. The writer types the word in red, then a bare red «[hover trigger]», then the
		// definition in black to the end of the paragraph («… police or the» + red «District Court.» + red «[hover trigger]» + «The
		// local authority where judges help solve problems when a law is broken.», OSAH301). Red is the writer's note, so the word
		// was dropped and the definition printed as its own paragraph; the published page hovers the word with the definition.
		// Rebuilt to the usual form: the word black, then red «[hover trigger: definition]». Data
		// red_runs.bracket_donation.postfix_hover {marker_pattern, max_term_chars}; env HOVERPOSTFIX_OFF.
		{
			const _ph = rules.red_runs?.bracket_donation?.postfix_hover;
			if (_ph && _ph.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[_ph.env ?? "HOVERPOSTFIX_OFF"])) {
				const mk = new RegExp(_ph.marker_pattern ?? "^\\s*\\[\\s*hover\\s*-?\\s*trigger\\s*\\]\\s*$", "i");
				const maxT = _ph.max_term_chars ?? 60;
				for (let k = 0; k + 2 < pieces.length; k++) {
					if (!pieces[k].red) continue;
					const term = pieces[k].text;
					if (!term.trim() || /[\[\]]/.test(term) || term.trim().length > maxT) continue;
					// the marker may span red pieces (spaces between); gather red pieces after the term
					// (a blank black piece between them is spacing, not lesson text)
					let j = k + 1, mtxt = "";
					while (j < pieces.length && (pieces[j].red || !pieces[j].text.trim())) { mtxt += pieces[j].text; j++; }
					if (!pieces.slice(k + 1, j).some((x) => x.red)) continue;
					if (!mk.test(mtxt) || j >= pieces.length) continue;
					const rest = pieces.slice(j);
					if (rest.some((x) => x.red) || /[\[\]\n]/.test(rest.map((x) => x.text).join(""))) continue;
					const def = rest.map((x) => x.text).join("").trim();
					if (!def) continue;
					const before = pieces[k - 1] && !pieces[k - 1].red && !/\s$/.test(pieces[k - 1].text) ? " " : "";
					// the word's closing stop goes after the marker, so the hover covers the word and the stop stays outside it
					const tw = term.trim(), stop = (/[.,;:!?]+$/.exec(tw) || [""])[0], word = tw.slice(0, tw.length - stop.length);
					if (!word.trim()) continue;
					pieces.splice(k, pieces.length - k,
						{ ...pieces[k], text: before + word, red: false },
						{ ...pieces[k], text: " [hover trigger: " + def + "]", red: true },
						...(stop ? [{ ...pieces[k], text: stop, red: false }] : []));
					break;
				}
			}
		}

		// THE UNDERLINE GUARD: only an underlined piece INSIDE a sentence keeps its mark — when no black piece without an
		// underline holds a letter or digit (a whole underlined line, usually a heading), every mark goes; a marked piece with
		// no letter or digit (an underlined blank of spaces) stays plain too. A piece the bracket donation above turned red
		// is skipped by the serialiser's red branch. Data formatting_markers.underline.content_pattern.
		// Two more marks are the writer's AUTHORING marks, not emphasis: an underlined phrase whose next non-blank piece is
		// a red writer instruction (`__techniques__ [definition: …]`, `__open question__ [roll-over definition: …]` — the
		// underline shows which words the hover / link acts on), and every underline in a paragraph whose black text carries
		// a raw address (`[Recording link] https://… __Please clip at:__` — a typed link label). Data
		// formatting_markers.underline.before_instruction / url_pattern.
		if (pieces.some((p) => p.under)) {
			const _ulCfg = rules.formatting_markers?.underline ?? {};
			const _ulc = new RegExp(_ulCfg.content_pattern ?? "[\\p{L}\\p{N}]", "u");
			const plainBlack = pieces.some((p) => !p.red && !p.under && _ulc.test(p.text));
			const urlLine = !!_ulCfg.url_pattern && pieces.some((p) => !p.red && new RegExp(_ulCfg.url_pattern, "i").test(p.text));
			// a list item the writer underlined whole is a group heading inside the list: its words turn bold
			// (formatting_markers.underline.whole_list_item_bold; env ULLISTBOLD_OFF)
			const _wlb = _ulCfg.whole_list_item_bold;
			if (list && !plainBlack && !urlLine && _wlb && _wlb.enabled !== false
				&& !(typeof process !== "undefined" && process.env && process.env[_wlb.env ?? "ULLISTBOLD_OFF"])) {
				for (const p of pieces) if (p.under && !p.red && _ulc.test(p.text)) p.bold = true;
			}
			for (const p of pieces) if (p.under && (!plainBlack || urlLine || p.red || !_ulc.test(p.text))) delete p.under;
			if (_ulCfg.before_instruction !== false) {
				for (let k = 0; k < pieces.length; k++) {
					if (!pieces[k].under) continue;
					let e = k;   // the phrase: underlined pieces joined across whitespace-only black pieces
					while (e + 1 < pieces.length && !pieces[e + 1].red && (pieces[e + 1].under || !String(pieces[e + 1].text).trim())) e++;
					let n = e + 1;
					while (n < pieces.length && !pieces[n].red && !String(pieces[n].text).trim()) n++;
					if (n < pieces.length && pieces[n].red) for (let q = k; q <= e; q++) delete pieces[q].under;
					k = e;
				}
			}
		}

		// THE COLOUR SLIP MID-WORD. Red text that stops inside a word — the black run after it carries the word on with no
		// space («Think about these questions a» + «s you watch:») — is learner text the writer left red by accident, not an
		// instruction: the words after the red run's last tag bracket turn black, in the following run's own formatting, so the
		// sentence reads whole.
		// Data Input_Doc_Rules.json red_runs.midword_colour_slip; env REDSLIP_OFF.
		const _ms = rules.red_runs?.midword_colour_slip;
		if (_ms && _ms.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[_ms.env ?? "REDSLIP_OFF"])) {
			for (let k = 0; k + 1 < pieces.length; k++) {
				const p = pieces[k], q = pieces[k + 1];
				if (!p.red || q.red || !/^\p{Ll}/u.test(String(q.text))) continue;
				const cut = String(p.text).lastIndexOf("]") + 1;
				const tail = String(p.text).slice(cut);
				if (!/\p{L}$/u.test(tail) || /\[/.test(tail)) continue;
				if (tail.trim().split(/\s+/).length < (_ms.min_words ?? 2)) continue;
				const lead = /^\s*/.exec(tail)[0];
				const parts = cut || lead ? [{ ...p, text: String(p.text).slice(0, cut) + lead }, { ...q, text: tail.slice(lead.length) }] : [{ ...q, text: String(p.text) }];
				pieces.splice(k, 1, ...parts.filter((x) => x.text !== ""));
				k += parts.length - 1;
			}
		}

		// ---- serialise the pieces into the corpus marker-text form ------
		let out = "";
		let i = 0;
		while (i < pieces.length) {
			if (pieces[i].red) {
				// Merge a run of consecutive red runs into ONE marker span.
				//
				// We also BRIDGE a stray NON-RED whitespace run that sits in
				// the MIDDLE of a tag, between two red runs. Word sometimes
				// splits what the writer typed as a single, uniformly-red
				// "[tag]" into several separate XML runs, and in the process
				// can lose the red colour on just the interior space
				// character — which fragments one tag into two separate
				// marker spans. A real example of the broken shape this
				// produces: a tag like
				// "[Please embed this journal story (as in ANZHFUN01 phase 2]"
				// arriving as two pieces — "...phase 2" coloured red, then a
				// single space that lost its colour, then "]" coloured red
				// again.
				// The bridge only fires when ALL of these are true:
				//   - the red text collected SO FAR is mid-tag (it has an
				//     unmatched "[" that hasn't been closed by a "]" yet)
				//   - the non-red gap run is pure whitespace (nothing else)
				//   - the very NEXT run after the gap is red again
				// That combination means it's safe to re-glue the two red
				// pieces back into one tag — it can never accidentally pull
				// in real black body text, and it can never merge two
				// separate, complete tags into one.
				// (The ordinary case — Word splitting same-colour text into
				// multiple runs, e.g. "[Tab 1: I" + "ntroduction" + "]" —
				// is already handled by the consecutive-red merge loop
				// below; this bridge only covers the case where the colour
				// itself gets dropped on one small gap.)
				// Data flag: Input_Doc_Rules.json red_runs.bridge_split_tag
				// Env toggle: REDBRIDGE_OFF (disables the bridge, so the tag
				// stays fragmented into two marker spans)
				const bridgeOn = rules.red_runs.bridge_split_tag
					&& !(typeof process !== "undefined" && process.env && process.env.REDBRIDGE_OFF);
				let redText = "";
				let lastRed = null;   // the last red run merged into the span (the marker-tail letters below)
				while (i < pieces.length) {
					if (pieces[i].red) { redText += pieces[i].text; lastRed = pieces[i]; i++; continue; }
					// SOFT-BREAK-ONLY GAP. A soft line break often lives in a COLOURLESS run of
					// its own between two red runs ("[Overview]" ⏎ "[H3] Knowledge" — one
					// paragraph, the tags on separate lines). The "\n" that run contributes must
					// merge INTO the red span — otherwise it would SPLIT the span in two and
					// change tag GRANULARITY (on SSOG103 the standalone "[Overview]" alias would
					// flip the whole lesson-menu partition). Utils.Fold collapses the \n, so the
					// merged span parses exactly like the glued form (primary/tags/RenderText
					// identical). ONLY a pure-newline piece bridges this way — a piece with any
					// other character (even a plain space) is a visible separator and keeps the
					// two-span behaviour.
					if (pieces[i].text && /^\n+$/.test(pieces[i].text)
						&& i + 1 < pieces.length && pieces[i + 1].red) {
						redText += pieces[i].text; i++; continue;
					}
					const opens = (redText.match(/\[/g) || []).length;
					const closes = (redText.match(/\]/g) || []).length;
					if (bridgeOn && opens > closes && pieces[i].text.trim() === ""
						&& i + 1 < pieces.length && pieces[i + 1].red) {
						redText += pieces[i].text; i++; continue;   // bridge the whitespace gap mid-tag
					}
					break;
				}
				// THE MARKER'S TAIL LETTERS. A writer types a red marker and keeps red for the first letter or two of the next
				// word («[definition: » + «O» + black «utside of …», «[button]» + «S» + «ubmit»): merged into the span above, the
				// letters would become the marker's tail and the word would ship cut. When the span's LAST red run is a few
				// letters glued to a black piece that opens with a lowercase letter, and the span before them holds a «[» / «(»
				// and ends at a boundary, the letters go back to the black word (also when the writer typed the marker's
				// closing «]» black after a definition: the word is whole either way). Data red_runs.marker_tail_letters; env
				// REDTAILLETTER_OFF.
				const _mt = rules.red_runs.marker_tail_letters;
				if (_mt && _mt.enabled !== false && lastRed && i < pieces.length && !pieces[i].red
					&& !(typeof process !== "undefined" && process.env && process.env[_mt.env ?? "REDTAILLETTER_OFF"])) {
					const raw = String(lastRed.text ?? "");
					const frag = raw.trim();
					const head = redText.slice(0, redText.length - raw.length) + raw.slice(0, raw.length - raw.trimStart().length);
					if (redText.endsWith(raw) && !/\s$/.test(raw) && frag.length <= (_mt.max_chars ?? 4)
						&& new RegExp(_mt.letters_pattern ?? "^\\s*\\p{L}+$", "u").test(raw)
						&& /^\p{Ll}/u.test(String(pieces[i].text ?? ""))
						&& head.trim() && new RegExp(_mt.marker_pattern ?? "[\\[(]", "u").test(head)
						&& new RegExp(_mt.boundary_pattern ?? "[\\s:\\[\\]()]$", "u").test(head)) {
						redText = head;
						pieces[i].text = frag + pieces[i].text;
					}
				}
				// A WHITESPACE-ONLY red span: sometimes a writer accidentally
				// colours just a single space or tab character red, with no
				// real text in it. If we wrapped that lone space in a
				// [RED TEXT] marker like any other red span, PageSplitter
				// would treat it as a standalone tag-like item and FRAGMENT
				// the paragraph in two at that point — e.g. "**Banter is**
				// like other things..." would get chopped into two separate
				// <p> elements right at the accidentally-red space. Instead,
				// when the collected red text is NOTHING BUT whitespace, we
				// just emit a single plain space character (no marker at
				// all) so the paragraph stays in one piece. This only ever
				// fires when the red run is PURE whitespace — any real
				// [tag] or written instruction (anything with actual
				// non-whitespace content) always keeps its marker and is
				// never dropped.
				// Data flag: Input_Doc_Rules.json red_runs.collapse_whitespace_only
				// Env toggle: REDWS_OFF (off: the whitespace is wrapped in a
				// marker and the paragraph fragments)
				const collapseRedWs = rules.red_runs.collapse_whitespace_only
					&& !(typeof process !== "undefined" && process.env && process.env.REDWS_OFF);
				// THE SIDE WORD TYPED AFTER THE BRACKET. «[Alert] RHS» is the writer's «[Alert RHS]»: a red span that is one callout
				// tag followed only by its side word reads with the word inside the bracket, so the right-hand box rules see it.
				// Data Input_Doc_Rules.json red_runs.side_word_into_tag; env SIDEWORDTAG_OFF.
				const _sw = rules.red_runs.side_word_into_tag;
				if (_sw && _sw.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[_sw.env ?? "SIDEWORDTAG_OFF"])) {
					redText = redText.replace(new RegExp(_sw.pattern, "i"), _sw.replace);
				}
				if (collapseRedWs && redText.trim() === "") out += " ";
				else out += `${rules.red_runs.marker_open}${redText}${rules.red_runs.marker_close}`;
			} else {
				// merge consecutive black runs sharing the same bold/italic
				const { bold, italic } = pieces[i];
				let blackText = "";
				while (i < pieces.length && !pieces[i].red
					&& pieces[i].bold === bold && pieces[i].italic === italic) {
					const _pt = pieces[i].vert ? DocxExtractor.#vertWrap(pieces[i], out + blackText, rules) : pieces[i].text;   // superscript / subscript sentinels
					blackText += pieces[i].under ? DocxExtractor.#underWrap(_pt) : _pt; i++;   // underline sentinels
				}
				// markdown markers only when the text has substance —
				// never wrap pure whitespace (it renders as stray asterisks)
				if (blackText.trim()) {
					// PRESERVING THE SPACE BEFORE A BOLD/ITALIC WORD: trim()
					// removes whitespace from BOTH ends, but Word often stores
					// the space BETWEEN two words as the LEADING character of
					// the next styled run rather than as the TRAILING
					// character of the previous run. For example, the plain
					// run might contain "...their" (no trailing space) while
					// the very next bold run contains " wellbeing or hauora"
					// (WITH a leading space). If we simply trim() that bold
					// run's text, we lose the leading space and the two words
					// get glued together with no gap: "their<b>wellbeing...".
					// So we restore the leading space SYMMETRICALLY with the
					// trailing space — but ONLY when the original run actually
					// started with a space, so a case where the words were
					// genuinely meant to run together (no leading space in the
					// source) is left exactly as it was.
					// Data flag: Input_Doc_Rules.json formatting_markers.preserve_leading_space
					// Env toggle: BOLDSPACE_OFF (off: only the trailing space is
					// restored, not the leading one)
					const keepLead = rules.formatting_markers.preserve_leading_space
						&& !(typeof process !== "undefined" && process.env && process.env.BOLDSPACE_OFF);
					// a tab at the run's edge separates words as a space does («Ich» + tabs + «habe»); formatting_markers
					// .edge_tab_space, env STYLETABSPACE_OFF
					const tabCfg = rules.formatting_markers.edge_tab_space;
					const tabOn = !!tabCfg && tabCfg.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[tabCfg.env ?? "STYLETABSPACE_OFF"]);
					const lead = (keepLead && (blackText.startsWith(" ") || (tabOn && blackText.startsWith("\t")))) ? " " : "";
					const tail = (blackText.endsWith(" ") || (tabOn && blackText.endsWith("\t"))) ? " " : "";
					// A STYLED RUN ACROSS A SOFT LINE BREAK: a run that holds the writer's soft break ("\n") is wrapped line
					// by line, so the per-line split downstream never leaves "**Strong g" / "Soft g**" with the markers
					// shown. Data formatting_markers.wrap_per_line {bold, italic}; env STYLEPERLINE_OFF (the single wrap).
					const wpl = rules.formatting_markers.wrap_per_line;
					const perLine = /\n/.test(blackText.trim()) && !!wpl && wpl.enabled !== false
						&& ((bold && wpl.bold !== false) || (!bold && italic && wpl.italic === true))
						&& !(typeof process !== "undefined" && process.env && process.env[wpl.env ?? "STYLEPERLINE_OFF"]);
					if (perLine) {
						const mk = bold ? rules.formatting_markers.bold : rules.formatting_markers.italic;
						blackText = blackText.split("\n").map((seg) => {
							if (!seg.trim()) return seg;
							const sl = (keepLead && seg.startsWith(" ")) ? " " : "";
							const st = seg.endsWith(" ") ? " " : "";
							return `${sl}${mk}${seg.trim()}${mk}${st}`;
						}).join("\n");
					}
					else {
						// A STYLED RUN THAT ENDS (OR OPENS) WITH THE WRITER'S SOFT BREAK keeps the break outside its markers
						// («**Did you …?**» + "\n" + «Make sure …»); the trim below would delete it and glue the next line on.
						// Data formatting_markers.wrap_per_line.edge_break; env STYLEEDGEBR_OFF.
						const eb = wpl?.edge_break;
						const ebOn = !!eb && eb.enabled !== false
							&& !(typeof process !== "undefined" && process.env && process.env[eb.env ?? "STYLEEDGEBR_OFF"]);
						const bLead = ebOn && /^\s*\n/.test(blackText) && blackText.trim() ? "\n" : lead;
						const bTail = ebOn && /\n\s*$/.test(blackText) && blackText.trim() ? "\n" : tail;
						// words both bold and italic keep both (formatting_markers.bold_italic; env BOLDITALIC_OFF)
						const bi = rules.formatting_markers.bold_italic;
						// not beside another styled run: their markers would run together
						// (a space at the edge between them keeps the markers apart: formatting_markers.bold_italic.spaced_next; env BOLDITALICSPACE_OFF)
						const _bisn = bi?.spaced_next;
						const _spacedNext = !!_bisn && _bisn.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[_bisn.env ?? "BOLDITALICSPACE_OFF"])
							&& !!pieces[i] && (bTail === " " || /^s/.test(String(pieces[i].text ?? ""))
								// THE SPACE MAY OPEN THE NEXT RUN: «***Two Cars, One Night***» then « **by Taika Waititi**» (ENGS302 lesson 2's
								// heading) — Word keeps the space at the head of the bold run, and the test above reads the letter «s», not a
								// space, so the name lost its italics. Data formatting_markers.bold_italic.spaced_next.next_leads_space;
								// env BOLDITALICLEAD_OFF.
								|| (!!_bisn.next_leads_space && _bisn.next_leads_space.enabled !== false
									&& !(typeof process !== "undefined" && process.env && process.env[_bisn.next_leads_space.env ?? "BOLDITALICLEAD_OFF"])
									&& /^\s/.test(String(pieces[i].text ?? ""))));
						// inside an italic sentence («*showed strong* ***leadership*** *as he …*», «***Feilding****,*»): a space before the word keeps
						// the markers apart, and a stop or comma styled after it needs no marks (bold_italic.in_italic; env BOLDITALICMIX_OFF)
						const _bimx = bi?.in_italic;
						const _mix = bold && italic && !!_bimx && _bimx.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[_bimx.env ?? "BOLDITALICMIX_OFF"]);
						if (_mix && pieces[i] && !pieces[i].red && (pieces[i].bold || pieces[i].italic) && !(pieces[i].bold && pieces[i].italic) && String(pieces[i].text ?? "").trim() && !/[\p{L}\p{N}*]/u.test(pieces[i].text)) {
							const _stop = /^[^\s]+/.exec(pieces[i].text)?.[0];   // a bold colon or question mark stays bold with the word
							if (pieces[i].bold && _stop && !bTail) { blackText = blackText.trimEnd() + _stop; pieces[i].text = pieces[i].text.slice(_stop.length); }
							pieces[i].bold = false; pieces[i].italic = false;
						}
						const _styledNext = !_spacedNext && !!pieces[i] && !pieces[i].red && (pieces[i].bold || pieces[i].italic) && !!String(pieces[i].text ?? "").trim();
						if (bold && italic && bi && bi.enabled !== false && /[\p{L}\p{N}]/u.test(blackText) && !blackText.includes("*") && !_styledNext && !(_mix ? /\*$/.test(out + bLead) : /\*\s*$/.test(out))
							&& !(typeof process !== "undefined" && process.env && process.env[bi.env ?? "BOLDITALIC_OFF"])) {
							const mk = rules.formatting_markers.italic + rules.formatting_markers.bold;
							blackText = `${bLead}${mk}${blackText.trim()}${mk}${bTail}`;
						}
						else if (bold) blackText = `${bLead}${rules.formatting_markers.bold}${blackText.trim()}${rules.formatting_markers.bold}${bTail}`;
						else if (italic)blackText = `${bLead}${rules.formatting_markers.italic}${blackText.trim()}${rules.formatting_markers.italic}${bTail}`;
					}
				}
				out += blackText;
			}
		}

		// bullet / number prefix so the downstream list builder sees the corpus form.
		// LEADING INDENT encodes the nesting level (2 spaces per ilvl) — #renderBlackText
		// reads it to build nested <ul>/<ol>; a flat (ilvl 0) list is unchanged.
		const indent = "  ".repeat(Math.max(0, listLevel));
		if (list === "bullet" && out.trim()) out = `${indent}${rules.formatting_markers.bullet_prefix}${out}`;
		if (list === "number" && out.trim() && !/^\s*\d+[.)]/.test(out)) out = `${indent}${wordNumber ?? 1}. ${out}`;
		// A HEADING ENDS A LIST'S CONTINUATION: a non-list paragraph that opens with one of the
		// data-listed structural tags ([H3], [Title bar], [Lesson] …) or carries a Word heading
		// style starts a new section, so every list counter starts again after it (the writer's
		// reused "Today we will:" list under each activity heading reads 1, 2, 3 each time).
		if (wordNumber === null && list !== "number" && numFormats.wordCount && wnc && wnc.enabled !== false
			&& Array.isArray(wnc.reset_tags) && numFormats.wordCount.counters.size) {
			const lead = out.replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, "").trim().match(/^\[([^\]\[]{1,40})\]/)?.[1];
			const word = lead ? lead.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim() : "";
			const styled = new RegExp(wnc.reset_style_pattern ?? "^$", "i").test(xml.match(/<w:pStyle w:val="([^"]+)"/)?.[1] ?? "");
			if (styled || (word && wnc.reset_tags.some((t) => word === t || word.startsWith(t + " ")))) numFormats.wordCount.counters.clear();
		}

		// ANSWER-MARK side-channel: merge consecutive same-kind marked
		// pieces (Word fragments one highlighted phrase into several runs; a pure
		// whitespace gap between two same-kind marked pieces bridges — the red-merge
		// convention). block.text is untouched — the marks travel beside it.
		// Each mark also records `nth` — how many
		// times its text already occurred in the paragraph's plain text BEFORE it — so a
		// consumer can place it when the same words occur twice on one line (ARFUN04 3N: the
		// label "**Contrast:**" and the answer "(Contrast/Emphasis)"). Side-channel only.
		// Data: Input_Doc_Rules.answer_marks.occurrence_index   Env toggle: ANSWERKEY_OFF
		const marks = [];
		{
			const nthOn = rules.answer_marks?.occurrence_index !== false
				&& !(typeof process !== "undefined" && process.env && process.env.ANSWERKEY_OFF);
			let cur = null, plain = "";
			const flush = () => {
				if (cur && cur.text.trim()) {
					const t = cur.text.trim();
					const mk = { text: t, kind: cur.kind };
					if (nthOn) {
						mk.nth = Utils.CountOccurrences(plain.slice(0, cur.at + (cur.text.length - cur.text.trimStart().length)), t);
						if (cur.color) mk.color = cur.color;   // the highlight colour (the parser ticks yellow only)
					}
					marks.push(mk);
				}
				cur = null;
			};
			for (const p of pieces) {
				const at = plain.length;
				plain += p.text;
				if (p.mark) {
					if (cur && cur.kind === p.mark) { cur.text += p.text; continue; }
					flush(); cur = { text: p.text, kind: p.mark, at, color: p.markColor ?? null };
				} else if (cur && /^\s*$/.test(p.text)) cur.text += p.text;
				else flush();
			}
			flush();
		}

		const blk = { kind: "para", text: out, links, wtPage: page.current, list, listLevel };
		if (marks.length) blk.marks = marks;
		// the writer's coloured words, neighbours of one colour joined (answer_marks.own_colours; a side-channel, the text is untouched)
		{
			const tints = []; let last = null;
			for (const p of pieces) {
				if (p.own && last && last.color === p.own) last.text += p.text;
				else if (p.own) tints.push(last = { text: p.text, color: p.own });
				else if (last && !p.text.trim()) last.text += p.text;
				else last = null;
			}
			const kept = tints.filter((t) => t.text.trim()); if (kept.length) blk.tints = kept;
		}
		// the share of this paragraph's characters typed in red (the template's instruction colour) — a side-channel the
		// pasted-picture rule reads (a picture inside a red instruction, or right after one, is the writer's note, not content)
		{
			const all = pieces.reduce((n, p) => n + p.text.length, 0);
			blk.redShare = all ? Math.round(100 * pieces.filter((p) => p.red).reduce((n, p) => n + p.text.length, 0) / all) : null;
		}
		if (picsHere.length) {
			const cfg = rels.pictures.cfg;
			if (rels.pictures.mode === "files") {
				// files only: no picture line is made; the pictures wait on the registry's pending list for the caller's admission
				if (!(blk.redShare !== null && blk.redShare >= (cfg.red_share_min ?? 50))) rels.pictures.pending.push(...picsHere);
			} else if (!(blk.redShare !== null && blk.redShare >= (cfg.red_share_min ?? 50))) {
				// the token's bracket is emitted as a RED span (the template's tag colour, the extractor's own marker form), so the
				// normaliser reads «[image]» as the tag and the name as the words after it; the registry record is marked admitted
				const mo = rules.red_runs?.marker_open ?? "\u{1f534}[RED TEXT] ", mc = rules.red_runs?.marker_close ?? " [/RED TEXT]\u{1f534}";
				const toks = picsHere.map((p) => {
					const rec = rels.pictures.byName.get(p.name);
					if (rec) rec.admitted = true;
					const tok = Utils.FillTemplate(cfg.token ?? "[image] pasted:{name}", { name: p.name });
					const m = /^(\[[^\]]*\])(.*)$/s.exec(tok);
					return m ? mo + m[1] + mc + m[2] : tok;
				});
				if (!blk.text.trim()) blk.text = toks.join("\n");   // a picture-only paragraph IS the image line(s)
				else blk.pictures = toks;                            // a paragraph with words: the lines follow it (the caller places them)
			}
		}
		// A paragraph whose tag span came from a HYPERLINKED run is
		// marked on a side-channel (never in the text, so red-span granularity and every
		// downstream byte are identical by construction): MediaBuilder.media reads it to
		// render the words the writer typed inside the same hyperlink as the tag.
		if (pieces.some((p) => p.hyper)) blk.hyperTag = true;
		return blk;
	};

	/**
	 * A LESSON TYPED INSIDE A PROOFREADING-COLUMN TABLE IS THE PAGE'S OWN CONTENT. Some writers wrap each lesson in a table whose
	 * header row names the proofreading columns after the lesson's («English / Te Reo ║ PR1 ║ PR2») and whose one content row holds the
	 * whole lesson in its first cell, every other cell empty; the tags in that cell then read as a table's cell, not as the page (the
	 * accordion tag took the whole lesson into its hand-off box). The table is the writer's page wrapper, not a widget: its header row
	 * is dropped and the first cell of each content row is read in its place, paragraphs and nested tables as they stand. Only a
	 * top-level table whose header cells after the first all match header_cell_pattern, and whose content rows hold nothing outside
	 * their first cell, is read this way; every other table (an answer-space sort table keeps its empty columns) is left whole.
	 * Data: Input_Doc_Rules.proof_column_tables   Env toggle: PROOFTBL_OFF
	 *
	 * @param {string} bodyXml - the body's XML
	 * @param {Object} rules - Input_Doc_Rules.json
	 * @returns {string} the body XML with each such table replaced by its content rows' first cells
	 */
	static #unwrapProofTables(bodyXml, rules) {
		const cfg = rules?.proof_column_tables;
		if (!cfg || cfg.enabled === false || !bodyXml) return bodyXml;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "PROOFTBL_OFF"]) return bodyXml;
		const headRe = new RegExp(cfg.header_cell_pattern ?? "^\\s*PR\\s?\\d\\s*$", "i");
		const plain = (x) => [...x.matchAll(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join("").replace(/\s+/g, " ").trim();
		// the direct children of an element: its open and close tags, then each child named `tag` by depth
		const children = (xml, tag) => {
			const out = [];
			let pos = xml.indexOf(">") + 1;
			while (pos < xml.length) {
				const m = new RegExp(`<${tag}[ >]`, "g");
				m.lastIndex = pos;
				const f = m.exec(xml);
				if (!f) break;
				const end = this.#findClose(xml, f.index, tag);
				out.push(xml.slice(f.index, end));
				pos = end;
			}
			return out;
		};
		let out = "";
		let pos = 0;
		while (pos < bodyXml.length) {
			const at = bodyXml.indexOf("<w:tbl>", pos);
			if (at < 0) break;
			const end = this.#findClose(bodyXml, at, "w:tbl");
			const tbl = bodyXml.slice(at, end);
			let repl = null;
			const rows = children(tbl, "w:tr");
			if (rows.length >= 2) {
				const cellsOf = (r) => children(r, "w:tc");
				const head = cellsOf(rows[0]);
				const one = cfg.one_column;
				if (one && one.enabled !== false && head.length === 1 && !(typeof process !== "undefined" && process.env && process.env[one.env ?? "PROOFONECOL_OFF"])
					&& new RegExp(one.head_pattern, "iu").test(plain(head[0]))) {
					const body = rows.slice(1).map(cellsOf);
					if (body.every((cs) => cs.length === 1) && new RegExp(one.opens_pattern, "iu").test(plain(body[0][0])))
						repl = body.map((cs) => cs[0].replace(/^<w:tc\b[^>]*>(?:\s*<w:tcPr\b[\s\S]*?<\/w:tcPr>)?/, "").replace(/<\/w:tc>\s*$/, "")).join("");
				}
				if (head.length >= 2 && head.slice(1).every((c) => headRe.test(plain(c)))) {
					const body = rows.slice(1).map(cellsOf);
					if (body.every((cs) => cs.length === head.length && cs.slice(1).every((c) => plain(c) === ""))) {
						repl = body.map((cs) => cs[0].replace(/^<w:tc\b[^>]*>(?:\s*<w:tcPr\b[\s\S]*?<\/w:tcPr>)?/, "").replace(/<\/w:tc>\s*$/, "")).join("");
					}
				}
			}
			out += bodyXml.slice(pos, at) + (repl ?? tbl);
			pos = end;
		}
		return out + bodyXml.slice(pos);
	};

	/**
	 * Parses ONE table into a tableBlock, serialising each cell with the
	 * same paragraph logic (so red tags INSIDE tables keep their markers —
	 * interactives' data tables depend on this).
	 *
	 * @param {Map} [numFormats] - numId → bullet|number; read ONLY for the cellNumbered side-channel (a cell paragraph is
	 *        still parsed with an empty map, so its text keeps the «• » prefix and no list counter moves)
	 * @returns {Object} tableBlock
	 */
	static #parseTable(xml, rels, page, rules, numFormats = null) {
		const links = [];
		const rows = [];
		const rowLinks = [];   // hyperlinks per ROW — the media list parser
		                       // must never guess which row a URL belongs to
		// table page = page at the point the table starts; cell-level breaks
		// also bump the global counter as they're encountered
		const tablePage = page.current;

		let anyCellMark = false;
		const cellTints = [];   // the cells holding coloured words, each by its own text (answer_marks.own_colours)
		const cellMarks = [];   // rows-aligned: cellMarks[r][c] = [{text,kind}] (the answer-mark side-channel)
		// The merged-cell side-channel, rows-aligned: cellSpans[r][c] = { span, vmerge, col } — the cell's
		// w:gridSpan width, its w:vMerge state ("restart" / "continue" / null) and its grid column (after the
		// row's w:gridBefore). Kept only when the table has a merge; only the kept-table renderer reads it.
		let anySpan = false;
		const cellSpans = [];
		// The cell-paragraph side-channel, rows-aligned: cellParas[r][c] = the cell's own paragraphs (trimmed, in order) when it
		// holds two or more — the renderer's only way to tell a paragraph join from a writer's own « / ». Kept only when a cell has one.
		let anyParas = false;
		const cellParas = [];
		// The numbered-list side-channel, rows-aligned: cellNumbered[r][c] = the trimmed text of each of the cell's paragraphs
		// whose Word list is NUMBERED (its numId's level-0 format), or null. Kept only when a cell has one.
		let anyNumbered = false;
		const cellNumbered = [];
		// files only, place_in_cells (Input_Doc_Rules.pasted_pictures; env PASTEDCELLPIC_OFF): a cell's pasted pictures ride beside the rows
		const cellPicsOn = !!rels?.pictures && rels.pictures.mode === "files" && this.PlaceInCells(rels.pictures.cfg);
		let anyCellPic = false;
		const shade = rules.answer_shading, fills = shade && shade.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[shade.env]) ? [] : null;
		const acCfg = rules.answer_cells, cellFills = acCfg && acCfg.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[acCfg.env]) ? [] : null;
		const tickCfg = rules.answer_pictures, tickPics = tickCfg && tickCfg.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[tickCfg.env]) ? [] : null;
		const cellPics = [];   // rows-aligned: cellPics[r][c] = the names of the pictures pasted into that cell (never its text)
		for (const rowMatch of xml.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)) {
			const cells = [];
			const thisRowLinks = [];
			const thisRowMarks = [];
			const thisRowSpans = [];
			const thisRowParas = [];
			const thisRowNumbered = [];
			const thisRowPics = [];
			const thisRowFills = [];
			const thisRowCellFills = [];
			const thisRowTicks = [];
			const firstCell = rowMatch[0].search(/<w:tc\b/);
			const trPr = rowMatch[0].match(/<w:trPr\b[\s\S]*?<\/w:trPr>/);
			const before = trPr && (firstCell < 0 || trPr.index < firstCell) ? trPr[0].match(/<w:gridBefore\b[^>]*w:val="(\d+)"/) : null;
			let gridCol = before ? Number(before[1]) : 0;
			for (const cellMatch of rowMatch[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)) {
				const firstPara = cellMatch[0].search(/<w:p[ >]/);
				const tcPr = cellMatch[0].match(/<w:tcPr\b[\s\S]*?<\/w:tcPr>/);
				const props = tcPr && (firstPara < 0 || tcPr.index < firstPara) ? tcPr[0] : "";
				const gs = props.match(/<w:gridSpan\b[^>]*w:val="(\d+)"/);
				const span = gs ? Math.max(1, Number(gs[1])) : 1;
				const vm = props.match(/<w:vMerge\b([^>]*?)\/?>/);
				const vmerge = vm ? (/w:val="restart"/.test(vm[1]) ? "restart" : "continue") : null;
				if (span > 1 || vmerge) anySpan = true;
				thisRowSpans.push({ span, vmerge, col: gridCol });
				gridCol += span;
				// every paragraph in the cell, joined with the in-cell
				// line-break marker (corpus convention: " / ")
				const paras = [];
				const numbered = [];
				// each numbered line's place in its own list within the cell (list_numbering.cell_count; env CELLSTEPNUM_OFF)
				const ccfg = rules.list_numbering?.cell_count, cellCount = ccfg && ccfg.enabled !== false
					&& !(typeof process !== "undefined" && process.env && process.env[ccfg.env]) ? new Map() : null;
				if (cellCount) numbered.counts = [];
				const cm = [], ct = [];
				const pics = [];
				for (const pm of cellMatch[0].matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)) {
					const pend0 = cellPicsOn ? rels.pictures.pending.length : 0;
					const block = this.#parseParagraph(pm[0], rels, Object.assign(new Map(), { inCell: true }), page, rules);
					// A mark's nth counts the cell's EARLIER paragraphs too (the cell text
					// is its paragraphs joined) — computed before this paragraph joins them
					const before = paras.join(rules.table_markers.in_cell_line_break);
					if (block.text.trim()) paras.push(block.text.trim());
					if (block.pictures) { paras.push(...block.pictures); delete block.pictures; }   // the writer's pasted pictures: lines of the cell
					// files only, place_in_cells: the pictures this paragraph put on the pending list are the cell's pictures (the
					// registry admits them with the table; a table before the content start loses the side-channel)
					if (cellPicsOn && rels.pictures.pending.length > pend0) {
						for (const p of rels.pictures.pending.slice(pend0)) { pics.push(p.name); anyCellPic = true; }
					}
					const nid = numFormats ? pm[0].match(/<w:numId w:val="(\d+)"/)?.[1] : null;
					const nlv = parseInt(pm[0].match(/<w:ilvl w:val="(\d+)"/)?.[1] ?? "0", 10);
					const nkind = nid ? (this.#levelKind(numFormats, nid, nlv, rules) ?? numFormats.get(nid)) : null;
					if (nid && nid !== "0" && nkind === "number" && block.text.trim()) {
						numbered.push(block.text.trim());
						if (cellCount) {
							const levels = cellCount.get(nid) ?? [];
							levels.length = nlv + 1;
							levels[nlv] = (levels[nlv] ?? 0) + 1;
							cellCount.set(nid, levels);
							numbered.counts.push(levels[nlv]);
						}
					}
					links.push(...block.links);
					thisRowLinks.push(...block.links);
					if (block.tints) ct.push(...block.tints);
					if (block.marks) cm.push(...block.marks.map((mk) => (typeof mk.nth === "number" && before
						? { ...mk, nth: mk.nth + Utils.CountOccurrences(before, mk.text) } : mk)));   // the answer-mark side-channel
				}
				cells.push(paras.join(rules.table_markers.in_cell_line_break));
				if (ct.length) cellTints.push({ r: rows.length, c: cells.length - 1, cell: cells.at(-1), tints: ct });
				if (fills) thisRowFills.push(!paras.length && !pics.length && !/<w:(?:drawing|pict|sym|object)\b/.test(cellMatch[0]) ? (props.match(/<w:shd\b[^>]*w:fill="([^"]*)"/)?.[1] ?? "").toLowerCase().replace(new RegExp(shade.plain_fills), "") : null);
				// every cell's own colour, "" when it is plain (answer_cells)
				if (cellFills) thisRowCellFills.push((props.match(/<w:shd\b[^>]*w:fill="([^"]*)"/)?.[1] ?? "").toLowerCase().replace(new RegExp(acCfg.plain_fills), ""));
				// the picture a cell without words holds, by its own name (answer_pictures)
				if (tickPics) { const ids = [...cellMatch[0].matchAll(/<(?:a:blip|v:imagedata)\b[^>]*?r:(?:embed|id)="([^"]+)"/g)].map((m) => m[1]); thisRowTicks.push(paras.length ? null : ids.length === 1 ? ids[0] : ids.length ? null : ""); }
				thisRowParas.push(paras.length > 1 ? paras.slice() : null);
				if (paras.length > 1) anyParas = true;
				thisRowNumbered.push(numbered.length ? numbered : null);
				if (numbered.length) anyNumbered = true;
				thisRowMarks.push(cm);
				if (cm.length) anyCellMark = true;
				thisRowPics.push(pics.length ? pics : null);
			}
			rows.push(cells);
			rowLinks.push(thisRowLinks);
			cellMarks.push(thisRowMarks);
			cellSpans.push(thisRowSpans);
			cellParas.push(thisRowParas);
			cellNumbered.push(thisRowNumbered);
			cellPics.push(thisRowPics);
			if (fills) fills.push(thisRowFills);
			if (tickPics) tickPics.push(thisRowTicks);
			if (cellFills) cellFills.push(thisRowCellFills);
		}
		// AN ANSWER MARKED BY THE COLOUR OF ITS EMPTY CELL is the writer's tick (answer_shading; env ANSWERSHADE_OFF): nearly every
		// row has one coloured empty cell beside a plain empty one, the colour is one and it stands in more than one column
		if (fills && rows.length > shade.min_rows) {
			const hit = [], used = new Set(), cols = new Set();
			fills.forEach((r, i) => {
				const c = r.map((x, j) => (x ? j : -1)).filter((j) => j >= 0);
				if (i && c.length === 1 && r.includes("")) { hit.push([i, c[0]]); used.add(r[c[0]]); cols.add(c[0]); }
			});
			const lines = rows.slice(1).filter((r) => r.some((x) => x)).length;
			if (hit.length >= shade.min_rows && hit.length >= lines * shade.min_share && used.size === 1 && cols.size > 1) for (const [i, j] of hit) rows[i][j] = shade.mark;
		}

		// THE SAME PICTURE PASTED INTO THE ANSWER CELLS is the writer's tick (answer_pictures; env ANSWERPICTURE_OFF): nearly every row has
		// it in a cell with no words, beside a cell left empty, under a heading, in more than one column
		if (tickPics && rows.length > tickCfg.min_rows) {
			const hit = [], cols = new Set(), names = new Set(), lit = new Set();
			tickPics.forEach((r, i) => { if (i) r.forEach((x, j) => { if (x) { hit.push([i, j]); cols.add(j); names.add(x); lit.add(i); } }); });
			const lines = rows.slice(1).filter((r) => r.some((x) => x)).length;
			// one column of ticks, some rows ticked and some not («Scenario ║ Question Mark?»): answer_cells.one_column
			const oneCol = !!cellFills && cols.size === 1 && rows[0].length === 2 && [...cols][0] === 1 && lit.size > 1 && lines - lit.size > 1 && lines > 3;
			if (names.size === 1 && (oneCol || (cols.size > 1 && lit.size >= tickCfg.min_rows && lit.size >= lines * tickCfg.min_share)) && [...cols].every((j) => rows[0][j])
				&& tickPics.some((r, i) => i && [...cols].some((j) => r[j] === ""))) {
				for (const [i, j] of hit) { rows[i][j] = tickCfg.mark; if (cellPics[i]?.[j]) { if (rels?.pictures?.pending) rels.pictures.pending = rels.pictures.pending.filter((p) => !cellPics[i][j].includes(p.name)); cellPics[i][j] = null; } }
			}
		}

		// MORE WAYS A COLOURED CELL IS THE ANSWER (answer_cells; env ANSWERCELL_OFF), one colour in the whole table: several coloured empty
		// cells a row under headings; or, under each question's own row, a coloured empty cell in front of a choice, or the choice's cell itself
		if (cellFills && rows.length > acCfg.min_rows) {
			const asks = rows.map((r, i) => (r.length === 1 && r[0] ? i : -1)).filter((i) => i >= 0), body = rows.map((r, i) => i).filter((i) => i && rows[i].length > 1);
			const pick = (want) => { const h = []; for (const i of body) rows[i].forEach((x, j) => { if (cellFills[i][j] && want(x, i, j)) h.push([i, j]); }); return h; };
			const oneColour = (h) => new Set(h.map(([i, j]) => cellFills[i][j])).size === 1, red = (x) => /\[RED TEXT\]/.test(x);
			const empty = pick((x) => !x), filled = pick((x) => !!x);
			let hit = [];
			if (asks.length > 1 && asks[0] === 0) {
				// each question: some of its choices coloured and some not
				const groups = asks.map((a, k) => body.filter((i) => i > a && i < (asks[k + 1] ?? rows.length)));
				const fits = (h, cell) => h.length > 0 && oneColour(h) && groups.every((g) => { const n = h.filter(([i]) => g.includes(i)).length, all = g.flatMap((i) => rows[i].filter(cell)).length; return n > 0 && n < all; });
				if (!filled.length && empty.every(([i, j]) => rows[i][j + 1]) && fits(empty, (x) => !x)) hit = empty;
				else if (!empty.length && !filled.some(([i, j]) => red(rows[i][j])) && fits(filled, (x) => !!x)) hit = filled;
			} else if (!asks.length && !filled.length && empty.length && oneColour(empty)) {
				const lit = new Set(empty.map(([i]) => i)), cols = new Set(empty.map(([, j]) => j));
				if (empty.length > lit.size && cols.size > 1 && lit.size >= acCfg.min_rows && lit.size >= body.length * acCfg.min_share && [...cols].every((j) => rows[0][j]) && body.some((i) => [...cols].some((j) => !rows[i][j] && !cellFills[i][j]))) hit = empty;
			}
			for (const [i, j] of hit) rows[i][j] = rows[i][j] ? rows[i][j] + " " + acCfg.mark : acCfg.mark;
		}

		// TWO COLUMNS THAT PAIR BY COLOUR (colour_pairs; env COLOURPAIRS_OFF): every cell of the first has its own colour and the second has the
		// same colours in another order; the second column is set so that each row holds a pair
		const cp = rules.colour_pairs;
		if (cellFills && cp?.enabled && !(typeof process !== "undefined" && process.env && process.env[cp.env]) && rows.every((r) => r.length === 2)) {
			const at = rows.map((r, i) => i).filter((i) => cellFills[i][0] && cellFills[i][1] && rows[i][0] && rows[i][1] && cellFills[i][0] !== cellFills[i][1] || (cellFills[i][0] && cellFills[i][0] === cellFills[i][1] && i > 0));
			const A = at.map((i) => cellFills[i][0]), B = at.map((i) => cellFills[i][1]);
			if (at.length >= cp.min_rows && at.length >= rows.length - 1 && at.every((i, k) => i === at[0] + k) && new Set(A).size === A.length && new Set(B).size === B.length && A.every((x) => B.includes(x)) && A.some((x, k) => x !== B[k]) && !at.some((i) => (rowLinks[i] ?? []).length)) {
				const from = A.map((x) => at[B.indexOf(x)]);
				for (const t of cellTints) if (t.c === 1 && at.includes(t.r)) t.r = at[from.indexOf(t.r)];
				for (const g of [rows, cellMarks, cellParas, cellNumbered, cellPics]) { const col = from.map((i) => g?.[i]?.[1]); at.forEach((i, k) => { if (g?.[i] && col[k] !== g[i][1]) { g[i] = [...g[i]]; g[i][1] = col[k]; } }); }
			}
		}

		// A POP-UP THAT IS A TITLE AND ONE LINK, INSIDE THE LESSON'S OWN READING (pop_link_cells; env CELLPOPLINK_OFF): a button with that link
		const pl = rules.pop_link_cells;
		if (pl?.enabled && !(typeof process !== "undefined" && process.env && process.env[pl.env]) && rows.length <= pl.max_rows) {
			const R = "\u{1f534}\\[RED TEXT\\]", E = "\\[\\/RED TEXT\\]\u{1f534}", all = new RegExp(`${R}\\s*\\[\\s*(?:modal|pop[\\s-]?(?:up|out))\\b`, "giu"), one = new RegExp(`(${R}\\s*\\[\\s*)(?:modal|pop[\\s-]?(?:up|out))(\\s*\\]\\s*${E}\\s*[^\\u{1f534}\\n]{3,${pl.title_max}}?https?:\\/\\/)`, "giu"), reads = new RegExp(`${R}\\s*\\[\\s*body\\s*\\]\\s*${E}\\s*[^\\u{1f534}]{${pl.min_reading},}`, "iu");
			// the title and its first address are the button; what else is typed on that line (where the page came from) is a note under it
			const lb = rules.table_markers.in_cell_line_break, swap = (t) => { if (!t.match(one)) return [t]; const k = t.replace(one, `$1${pl.tag}$2`), m = /^([\s\S]*?https?:\/\/[^\s\u{1f534}\]]+(?:\s*\[LINK:[^\]]*\])?)([\s\S]*)$/u.exec(k), rest = (m?.[2] ?? "").replace(/\[LINK:[^\]]*\]|\u{1f534}?\[\/?RED TEXT\]\u{1f534}?|__/gu, " ").replace(/https\s*:/g, "https:").replace(/\s+/g, " ").trim(); return [...(m && /[\p{L}]/u.test(rest) ? [m[1], `\u{1f534}[RED TEXT] ${rest} [/RED TEXT]\u{1f534}`] : [k]), `\u{1f534}[RED TEXT] ${pl.note} [/RED TEXT]\u{1f534}`]; };
			rows.forEach((r, i) => r.forEach((x, j) => { if (!reads.test(x) || (x.match(all) ?? []).length !== (x.match(one) ?? []).length || new RegExp(pl.not_link, "i").test(x)) return; r[j] = x.split(lb).flatMap(swap).join(lb); if (cellParas[i]?.[j]) cellParas[i][j] = cellParas[i][j].flatMap(swap); }));
		}

		// the corpus text form — what the tag pipeline scans
		const tm = rules.table_markers;
		const text = [
			tm.open,
			...rows.map((cells) => `${tm.row_prefix}${cells.join(tm.column_separator)}`),
			tm.close,
		].join("\n");

		const blk = { kind: "table", rows, rowLinks, links, wtPage: tablePage, text };
		if (cellTints.length) blk.cellTints = { rows: rows.length, list: cellTints };
		if (anyCellMark) blk.cellMarks = cellMarks;   // the answer-mark side-channel
		if (anySpan) blk.cellSpans = cellSpans;       // the merged-cell side-channel
		if (anyParas) blk.cellParas = cellParas;      // the cell-paragraph side-channel
		if (anyNumbered) blk.cellNumbered = cellNumbered;   // the numbered-list side-channel
		if (anyCellPic) blk.cellPics = cellPics;            // the cell-picture side-channel (files_only.place_in_cells)
		return blk;
	};

	/**
	 * Decodes the five XML entities Word writes into text content.
	 * @param {string} s
	 * @returns {string}
	 */
	/**
	 * Is a w:color hex a NEAR-RED (a shade the writer used AS red but
	 * red_hex_values does not name)? Pure arithmetic on the six hex digits against
	 * the data band; a non-hex value is never near-red.
	 */
	/**
	 * Does a run's text open a bracket whose FIRST WORD is one of the data-listed
	 * media heads ("[audio 1]", "[Audio button]", "[Video link]")? Case-folded; a multi-word
	 * head ("audio button") is matched as a prefix of the bracket's words. A bracket whose
	 * remaining words carry an EXCLUDED word ("[Audio Animation 1: …]" — a CS-animation
	 * brief, not a sound file) is never a media tag.
	 */
	static #hyperlinkedTagHead(text, heads, excludes = []) {
		const m = String(text).match(/\[\s*([^\]]{1,60})/);
		if (!m) return false;
		const inner = m[1].toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
		if (!inner) return false;
		if (excludes.length && inner.split(" ").some((w) => excludes.includes(w))) return false;
		return heads.some((h) => inner === h || inner.startsWith(h + " "));
	}

	static #nearRed(hex, nr) {
		if (!/^[0-9a-f]{6}$/.test(hex)) return false;
		const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
		return r >= (nr.min_r ?? 176) && g <= (nr.max_g ?? 64) && b <= (nr.max_b ?? 64);
	}

	static #decodeXml(s) {
		return s
			.replace(/&lt;/g, "<").replace(/&gt;/g, ">")
			.replace(/&quot;/g, '"').replace(/&apos;/g, "'")
			.replace(/&amp;/g, "&");
	};
}

// Node export hook; browsers ignore it.
if (typeof module !== "undefined") module.exports = { DocxExtractor, OmmlMathml };
