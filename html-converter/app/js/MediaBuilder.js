/**
 * MediaBuilder.js
 * ===========================================================================
 * WHAT THIS FILE DOES:
 * The MEDIA emitters, split out of ContentConverter (the main content-emitting
 * class) into their own file to keep that file's size manageable. An
 * [image] / [video] / [audio] tag resolves to a media element whose pasted
 * URL is an asset REFERENCE — that URL string itself is never shown as
 * visible page text. These statics build the embed (or the Mode-P
 * placeholder), strip out the reference-URL residue the reference site never
 * ships as visible text, and gather up the element's following black text
 * (its caption). Five statics, grouped by family:
 *
 *   - image  the Mode P (a visible placeholder plus a commented-out real
 *         reference, left for the developer) / Mode D (a direct <img>) image
 *         emitter; an iStock id found in the pasted URL drives the filename,
 *         otherwise a filename is slugified from the caption text; a
 *         title-form reference line (the hyperlink's anchor text) is dropped
 *         from the caption (IMGREFTITLE_OFF)
 *   - FinishImg  the alt-text + loading="lazy" post-fill applied to every
 *         content image built here and in TablesAndGrids.cellImage
 *         (IMGATTRS_OFF)
 *   - media  the video/audio emitter: a YouTube URL -> the site's standard
 *         embed form, any other URL -> a generic iframe, audio -> the audio
 *         player; carries the video-title drop (VIDTITLE_OFF) and its own
 *         raw-text URL search (MEDIAURLTEXT_OFF — note that the general
 *         element dispatcher elsewhere in ContentConverter keeps a SECOND,
 *         independent check of this same toggle at its own [Embed video]
 *         route)
 *   - stripMediaResidue  strips the reference URL plus any now-empty or
 *         orphaned parentheses left behind after removing it
 *         (MEDIAPAREN_OFF; the URL strip itself always runs unconditionally)
 *   - gatherFollowing  the "following black text" gatherer: collects a
 *         tag's own trailing text plus any directly-following black items
 *         (marking each one _consumed so the main render loop doesn't emit
 *         it a second time) — PUBLIC, because three OTHER call sites
 *         elsewhere in ContentConverter (the general element dispatcher,
 *         the side-alert column builder, and the callout-box opener) also
 *         need this same gathering logic
 *
 * WHY SEPARATE FILE:
 * These four methods were natural candidates for their own file because none
 * of them depend on ContentConverter's own internal state (its private
 * instance fields) — they only need DataService.Data (the shared global data
 * store, same as everywhere else in the app). Being self-contained like this
 * means they can live here without any awkward back-references into
 * ContentConverter.
 *
 * WHEN TO WORK HERE:
 * Any change to how an [image]/[video]/[audio] tag becomes its embed or
 * placeholder markup, how its reference URL gets cleaned out of the visible
 * caption text, or how its following caption text gets collected. Env
 * toggles VIDTITLE_OFF, MEDIAURLTEXT_OFF, MEDIAPAREN_OFF, and VIDEOICON_OFF
 * (all explained inline below, next to the behaviour they control) let each
 * individual behaviour be reverted for A/B comparison without a code change.
 * ===========================================================================
 */

class MediaBuilder {

	/**
	 * Image emitter. Renders either Mode P (a visible placeholder box, with a
	 * commented-out HTML comment holding the real image reference just below
	 * it — one of the only two places in the whole app an HTML comment is
	 * deliberately emitted) or Mode D (a direct <img> tag), depending on
	 * run.imageMode. Either way, the writer's pasted iStock URL is the asset
	 * REFERENCE — it gets consumed to build the output filename, and is
	 * never itself rendered as visible page text.
	 *
	 * @param {Object} it - the current content item, e.g.
	 *        { text: "[image]", block: { links: [{ target: "https://..." }] },
	 *          parse: { remainders: ["a smiling dog"] } }
	 * @param {Object[]} bodyItems - the page's flat list of content items (see gatherFollowing)
	 * @param {number} i - this item's index within bodyItems
	 * @param {ConversionRun} run - the current conversion run (drives imageMode)
	 * @returns {string[]} the rendered HTML fragments — the image markup,
	 *          plus any caption text found after it
	 */
	/**
	 * A TAGGED ITEM TAKES ITS OWN LINK, NOT THE LINE'S FIRST. Several tagged items on one line ("[Button: Virtual
	 * drumming] [Button: Incredibox demo]", "[image] … [video] …") share the paragraph's one block.links list, and each
	 * read links[0] — so the second sent the learner to the first one's address. When the block holds two or more links
	 * with different targets, the item takes the link whose words stand in its OWN words (it.blackAfter). Returns the
	 * target, or null when the rule does not decide (the caller's own reading stands).
	 * Data elements.item_own_link {enabled, env ITEMOWNLINK_OFF, min_text_chars}.
	 *
	 * A MEDIA item (kind "image" / "video") takes only a link of its own kind (data kind_patterns: a picture host or file,
	 * a video host); a kind with no pattern is never re-read, and a button (no kind) takes any address.
	 *
	 * @param {Object} it - the tagged content item
	 * @param {string} [kind] - "image" / "video" for a media item; omitted for a button
	 * @returns {string|null}
	 */
	static ItemOwnLink(it, kind) {
		const cfg = DataService.Data.EmitTemplates?.elements?.item_own_link;
		if (!cfg || cfg.enabled === false) return null;
		const kindRe = kind ? (cfg.kind_patterns?.[kind] ? new RegExp(cfg.kind_patterns[kind], "i") : null) : undefined;
		if (kindRe === null) return null;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "ITEMOWNLINK_OFF"]) return null;
		const links = (it?.block?.links ?? []).filter((l) => l && String(l.target ?? "").trim());
		if (links.length < 2 || new Set(links.map((l) => String(l.target).trim())).size < 2) return null;
		const fold = (s) => String(s ?? "").replace(/[*_]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
		const own = fold(it.blackAfter);
		if (!own) return null;
		const min = cfg.min_text_chars ?? 3;
		// the line's FIRST link stays the reading whenever its words are this item's own — the rule only corrects an item
		// whose own words hold another link's words and not the first one's (a garbled paste that runs two addresses
		// together, HIS1002 10.0, keeps the first)
		const first = fold(links[0].text);
		if (first.length >= min && own.includes(first)) return null;
		const hit = links.find((l) => { const t = fold(l.text); return t.length >= min && own.includes(t); });
		if (!hit || (kindRe && !kindRe.test(String(hit.target)))) return null;
		return String(hit.target).trim();
	}

	/**
	 * THE PICTURES THE WRITER ASKED FOR SIDE BY SIDE. Each side-by-side marker MediaBuilder.image left for a
	 * «[2 images next to each other]» request is replaced: when exactly N picture groups follow it with nothing between them
	 * (a picture, its file comment, its caption paragraph), they are wrapped in one row with one column each (col width
	 * 12 / N); otherwise the marker alone is dropped and the pictures stay as they are. Data image.side_by_side; env
	 * SIDEBYSIDE_OFF (the markers are never written then).
	 * @param {string} html - the page body
	 * @param {ConversionRun} run - the current conversion run
	 * @returns {string} the body with every marker resolved
	 */
	static sideBySidePostpass(html, run) {
		const sbs = DataService.Data.EmitTemplates.image?.side_by_side;
		html = String(html).replace(/\n?<!-- cv2-next-to \w+ -->/g, "");   // a request the alongside pass could not carry out leaves no trace
		if (!sbs || !String(html).includes("cv2-side-by-side")) return html;
		const group = /^\s*(<img\b[^>]*>)(\s*<!--\s*<img\b[^>]*>\s*-->)?(\s*<p class="captionText">[\s\S]*?<\/p>)?/;
		return String(html).replace(/<!-- cv2-side-by-side (\d) -->([\s\S]*?)(?=<!-- cv2-side-by-side \d -->|$)/g, (all, nStr, rest) => {
			const n = Number(nStr);
			const groups = []; let tail = rest;
			while (groups.length < n) {
				const g = tail.match(group); if (!g) break;
				groups.push(g[0].trim()); tail = tail.slice(g[0].length);
			}
			if (groups.length !== n) return rest.replace(/^\n/, "");
			const w = String(Math.floor(12 / n));
			const cols = groups.map((g) => [Utils.FillTemplate(sbs.col_open, { w }), g, sbs.col_close].join("\n"));
			return "\n" + [sbs.row_open, ...cols, sbs.row_close].join("\n") + tail;
		});
	};

	/**
	 * ANOTHER STOCK LIBRARY'S ADDRESS NAMES ITS PICTURE (image.other_stock; env OTHERSTOCK_OFF). A writer's [image] whose address
	 * is a Shutterstock (or another listed library's) page carries the picture's id and words in the address
	 * («shutterstock.com/image-photo/bearded-cyclist-sport-clothing-protective-helmet-1668248602»); the image path built an
	 * anonymous placeholder («image», image.jpg, no alt). Returns { label, filename, alt } from the first matching row, or null.
	 */
	static OtherStock(url, tpl) {
		const cfg = tpl?.other_stock;
		if (!cfg || cfg.enabled === false || !url) return null;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "OTHERSTOCK_OFF"]) return null;
		for (const row of cfg.rows ?? []) {
			const m = String(url).match(new RegExp(row.pattern, "i"));
			const id = m ? m[row.id_group ?? 1] : null;
			if (!id) continue;
			const words = String((row.words_group ? m[row.words_group] : "") ?? "").replace(/-+/g, " ").replace(/\s+/g, " ").trim();
			const alt = words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
			return { label: Utils.FillTemplate(row.label, { id }), filename: Utils.FillTemplate(row.filename, { id }), alt };
		}
		return null;
	};

	static image(it, bodyItems, i, run) {
		const tpl = DataService.Data.EmitTemplates.image;
		const out = [];
		// the writer's «[2 images next to each other]» is a layout request, not a picture: a marker the page post-pass reads
		// (image.side_by_side; env SIDEBYSIDE_OFF)
		const sbs = tpl.side_by_side;
		if (sbs && sbs.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[sbs.env ?? "SIDEBYSIDE_OFF"])
			&& !String(it.blackAfter ?? "").trim() && !(it.block?.links ?? []).length) {
			const m = String(it.text ?? "").match(new RegExp(sbs.tag_pattern, "i"));
			if (m) {
				const n = { two: 2, three: 3 }[m[1].toLowerCase()] ?? Number(m[1]);
				return [Utils.FillTemplate(sbs.marker, { n: String(n) })];
			}
		}
		// «[image – next to image below]», «[image – next to one above]»: the two pictures share a row (side_by_side.pair_tags; env IMGPAIRASK_OFF)
		const pt = sbs?.pair_tags;
		if (pt && sbs.enabled !== false && !(typeof process !== "undefined" && process.env && (process.env[sbs.env ?? "SIDEBYSIDE_OFF"] || process.env[pt.env ?? "IMGPAIRASK_OFF"]))) {
			const own = String(it.text ?? ""), up = new RegExp(pt.above_pattern, "i"), down = new RegExp(pt.below_pattern, "i");
			let j = i + 1;
			while (bodyItems[j] && bodyItems[j].type !== "tag") j++;
			if (!up.test(own) && (down.test(own) || (bodyItems[j]?.parse?.primary?.tag === "image" && up.test(String(bodyItems[j].text ?? "")))))
				out.push(Utils.FillTemplate(sbs.marker, { n: "2" }));
		}
		const gathered = this.gatherFollowing(it, bodyItems, i);
		// THE WRITER'S PASTED PICTURE (Input_Doc_Rules.pasted_pictures; env PASTEDPIC_OFF): its bytes are in hand, so either image
		// mode shows the picture itself and its file ships in images/; the words typed under it are its caption as for any image
		const pasted = this.PastedPicture(String(it.blackAfter ?? "").split("\n")[0], run) ?? this.PastedPicture(it.parse.remainders.join(" "), run);
		if (pasted) {
			out.push(this.PastedImg(pasted, run));
			const cap = this.stripMediaResidue(gathered.split("\n").filter((l) => !this.PastedPicture(l, run)).join("\n").trim());
			if (cap) out.push(...ListsAndRuns.renderBlackText(cap, run));
			return out;
		}
		let url = this.CanonicalStockUrl(this.ItemOwnLink(it, "image") ?? it.block?.links?.[0]?.target
			?? (gathered.match(/https?:\/\/[^\s\]\)"<>]+/)?.[0] ?? ""));
		// A STOCK PICTURE'S TITLE ON A LINE OF ITS OWN UNDER THE TAG IS A PICTURE (image.title_lines; env PICSLOT_OFF)
		const titleLines = this.StockTitleLines(bodyItems, i, tpl);
		// the address typed inside the tag's own red words («[insert image right] [iStock or something similar] https://…», ENWJ303)
		if (!url && tpl.title_lines?.tag_address && !(typeof process !== "undefined" && process.env && process.env[tpl.title_lines.env ?? "PICSLOT_OFF"]))
			url = this.CanonicalStockUrl(String(it.text ?? "").match(/https?:\/\/(?:www\.)?istockphoto\.com\/[^\s\]\)"<>]+/)?.[0] ?? "");
		if (!url && titleLines.size) { const [k, t] = titleLines.entries().next().value; url = this.CanonicalStockUrl(t); titleLines.delete(k); }
		if (!url) url = this.MediaListPictureByNumber(it, run);   // «[Insert media item 37]»: its Media List row names the picture

		// filename: iStock id when present (data rule), else a slug
		const istockId = url.match(/gm-?(\d{6,10})/)?.[1] ?? null;
		// another stock library's address names its picture too (image.other_stock; env OTHERSTOCK_OFF): its id in the label and
		// the file name, its address's words as the alt — the placeholder says which picture it stands for
		const os = istockId ? null : this.OtherStock(url, tpl);
		const filename = istockId
			? Utils.FillTemplate(tpl.filename_rules.istock, { id: istockId })
			: os ? os.filename
			: `${Utils.Slugify(it.parse.remainders.join(" ") || "image") || "image"}.jpg`;
		const label = istockId ? `iStock-${istockId}` : os ? os.label : "image";

		// a request that names no picture and gives no address: marked, so its empty box goes when the picture itself stands straight after it
		const twin = !url && label === "image" && this.BareRequest(it.text) ? String(it.text ?? "").replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, " ").replace(/\s+/g, " ").trim() : null;
		if (twin !== null) {
			const at = out.length;
			if (run.imageMode === "P") out.push(Utils.FillTemplate(tpl.mode_P.visible, { label }).replace(/\s*\/?>$/, ` data-cv2-na="${Utils.EscapeHtml(twin)}" />`), this.FinishImg(Utils.FillTemplate(tpl.mode_P.comment, { filename }), url, istockId, run));
			else out.push(this.FinishImg(Utils.FillTemplate(tpl.mode_D.visible, { filename }), url, istockId, run));
			out[at] = this.FinishImg(out[at], url, istockId, run);
		} else if (run.imageMode === "P") {
			out.push(this.FinishImg(Utils.FillTemplate(tpl.mode_P.visible, { label }), url, istockId, run));
			out.push(this.FinishImg(Utils.FillTemplate(tpl.mode_P.comment, { filename }), url, istockId, run));
		} else {
			out.push(this.FinishImg(Utils.FillTemplate(tpl.mode_D.visible, { filename }), url, istockId, run));
		}
		if (os && os.alt) for (let k = Math.max(0, out.length - (run.imageMode === "P" ? 2 : 1)); k < out.length; k++)
			out[k] = String(out[k]).replace(/alt=""/g, `alt="${Utils.EscapeHtml(os.alt)}"`);
		// «[image – next to paragraph above]»: a marker the page's alongside pass reads (alongside_above.own_tag; env PICNEXTTO_OFF)
		const ot = tpl.alongside_above?.own_tag;
		if (ot && ot.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[ot.env ?? "PICNEXTTO_OFF"])) {
			const m = String(it.text ?? "").match(new RegExp(ot.tag_pattern, "i"));
			if (m) out.push(Utils.FillTemplate(ot.marker, { what: /bullet/i.test(m[0]) ? "list" : /paragraph/i.test(m[0]) ? (/\btwo\b/i.test(m[0]) ? "2" : /\bthree\b/i.test(m[0]) ? "3" : "1") : "text" }));
		}

		// MEDIA-REFERENCE TITLE LINE DROP. When the
		// writer authors an image BY TITLE (the docx hyperlink's anchor TEXT is the
		// asset's title, e.g. "[image] Homogeneous Vs … – iStock", with the URL living
		// only in the link target), that title line is the media REFERENCE, not a
		// caption — the same class as the video-title drop, and the gold library never
		// ships such reference paragraphs (no "Download Image Now" <p>s). The
		// drop is scoped to the element's OWN text lines only (it.blackAfter), keeping
		// genuinely-following prose, and a line is dropped only when (a) it fold-equals
		// a non-URL hyperlink anchor of this same paragraph (the anchor IS the
		// reference), or (b) it matches the data-driven iStock reference-form pattern
		// (catches an anchor the extractor split across runs). Data flag:
		// elements.image_reference_title_drop. Env toggle: IMGREFTITLE_OFF.
		const refCfg = DataService.Data.EmitTemplates.elements?.image_reference_title_drop;
		const refDropOn = refCfg && refCfg.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env.IMGREFTITLE_OFF);
		let keep = gathered;
		if (refDropOn) {
			const own = it.blackAfter ?? "";
			const following = gathered.length > own.length ? gathered.slice(own.length) : "";
			const fold = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
			const anchors = (it.block?.links ?? [])
				.filter((l) => l.target && !/^https?:\/\//i.test(String(l.text ?? "").trim()))
				.map((l) => fold(l.text)).filter((t) => t.length >= (refCfg.min_anchor_length ?? 8));
			const refRe = new RegExp(refCfg.reference_line_pattern
				?? "download image now|stock (?:photo|illustration|vector)\\s*[\\u2013\\u2014-]", "i");
			const ownKept = own.split("\n").filter((line) => {
				const f = fold(line);
				if (!f) return true;
				if (anchors.includes(f)) return false;          // (a) the anchor IS this line
				if (refRe.test(f)) return false;                 // (b) the iStock reference form
				return true;
			}).join("\n");
			keep = ownKept + following;
		}

		// Whatever non-URL text was gathered is a caption / learner-facing line — keep it;
		// the URL itself never renders. Also strip out any now-empty or orphaned parenthesis
		// residue left behind once the URL is gone (shared stripMediaResidue below; env
		// MEDIAPAREN_OFF), which the reference site never ships as visible text.
		const caption = this.stripMediaResidue(keep);
		// THE CAPTION ON THE PICTURE'S OWN LINE. A picture from outside the stock libraries whose own line carries one short line
		// of words (and nothing follows it) is captioned: those words are the caption paragraph (image.own_line_caption; env in
		// its block). Every other caption keeps the plain paragraph.
		const olc = tpl.own_line_caption;
		if (caption && olc && olc.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[olc.env ?? "IMGCAPCLASS_OFF"])
			&& url && !istockId && !os && !caption.includes("\n")
			&& String(it.blackAfter ?? "").trim() && gathered.trim() === String(it.blackAfter ?? "").trim()
			&& caption.split(/\s+/).length <= (olc.max_words ?? 20) && caption.split(/\s+/).length >= (olc.min_words ?? 2)
			&& !(olc.reject_pattern && new RegExp(olc.reject_pattern, "iu").test(caption.trim()))) {
			out.push(Utils.FillTemplate(olc.template, { text: ListsAndRuns.inlineMarkup(caption) }));
			return out;
		}
		if (titleLines.size) {
			let buf = [];
			const flush = () => { const t = this.stripMediaResidue(buf.join("\n")); if (t) out.push(...ListsAndRuns.renderBlackText(t, run)); buf = []; };
			for (const line of keep.split("\n")) {
				const t = titleLines.get(this.#foldTitle(line));
				if (!t) { buf.push(line); continue; }
				flush(); titleLines.delete(this.#foldTitle(line));
				const u = this.CanonicalStockUrl(t), id = u.match(/gm-?(\d{6,10})/)[1], fn = Utils.FillTemplate(tpl.filename_rules.istock, { id });
				if (run.imageMode === "P") out.push(this.FinishImg(Utils.FillTemplate(tpl.mode_P.visible, { label: `iStock-${id}` }), u, id, run), this.FinishImg(Utils.FillTemplate(tpl.mode_P.comment, { filename: fn }), u, id, run));
				else out.push(this.FinishImg(Utils.FillTemplate(tpl.mode_D.visible, { filename: fn }), u, id, run));
			}
			flush();
			return out;
		}
		if (caption) out.push(...ListsAndRuns.renderBlackText(caption, run));
		return out;
	};

	/**
	 * ONE PICTURE, ONE BOX. «[image][media item 10]» over an address, «[6 images in a line]» over six pictures or «[image 1 label]» under one
	 * each became an empty grey box beside the real picture. The empty box goes when the picture stands straight after it; what the request
	 * said about the layout, and a character's name typed as the picture's label, go to the designer. Data image.empty_twin; env EMPTYTWIN_OFF.
	 * @param {string} html - the assembled page
	 * @returns {string}
	 */
	static DropEmptyTwins(html, run) {
		const c = DataService.Data.EmitTemplates.image?.empty_twin;
		if (!html) return html;
		if (c && c.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[c.env ?? "EMPTYTWIN_OFF"])) html = String(html).replace(new RegExp(c.panel_twin, "g"), "$1$2");   // a panel whose picture has its box twice, the writer's words about it between them
		// a character's name typed as the picture's label is the designer's, never a line of the lesson
		if (c && c.name_line && c.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[c.env ?? "EMPTYTWIN_OFF"])) html = String(html).replace(new RegExp(c.name_line, "gu"), (w, pic, name, ...a) => { const none = /text=image"/.test(pic); return (none && /^\s*<img\b(?![^>]*text=image")/.test(a.at(-1).slice(a.at(-2) + w.length)) ? "" : pic) + (none ? NotesAndComments.redFlag("[Image] " + name, run, "cs") : ""); });
		if (!String(html).includes("data-cv2-na=")) return html;
		const box = '<img\\b[^>]*data-cv2-na="([^"]*)"[^>]*>(?:\\s*<!--\\s*<img\\b[^>]*[^>]*>\\s*-->)?', real = '(?=<img\\b(?![^>]*data-cv2-na=)[^>]*(?:text=(?!image")|src="images/))';
		const plain = (s) => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
		const say = (q) => { const t = plain(q).trim(); return new RegExp(c.layout_pattern, "i").test(t) ? NotesAndComments.redFlag(t, run, "cs") + "\n" : ""; };
		let n = 0;
		const out = String(html)
			.replace(new RegExp(box + "\\s*<p>(" + c.name_pattern + ")</p>\\s*" + real, "gu"), (w, q, name) => { n++; return NotesAndComments.redFlag(`${plain(q)} ${plain(name)}`.trim(), run, "cs") + "\n"; })
			.replace(new RegExp(box + "\\s*(?=<p\\b)", "g"), (w, q) => (new RegExp(c.label_pattern, "i").test(plain(q)) ? (n++, "") : w))
			.replace(new RegExp(box + "\\s*" + real, "g"), (w, q) => { n++; return say(q); })
			.replace(/ data-cv2-na="[^"]*"/g, "");
		if (n) run?.AddNote?.("info", "MediaBuilder", `${n} empty picture box(es) beside the picture itself left out (image.empty_twin).`);
		return out;
	}

	static #foldTitle(s) { return String(s ?? "").replace(/[*_]/g, "").replace(/\s+/g, " ").trim().toLowerCase(); }

	/**
	 * The gathered lines after an image tag that are nothing but a stock picture's linked title («[Image]» / «Blackwater Goldmine …
	 * Stock Photo - Download Image Now - iStock»): folded line → address, in the writer's order. Data image.title_lines {host_pattern,
	 * min_chars}; env PICSLOT_OFF.
	 */
	static StockTitleLines(bodyItems, i, tpl) {
		const c = tpl?.title_lines, map = new Map();
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "PICSLOT_OFF"])) return map;
		const host = new RegExp(c.host_pattern, "i");
		for (let j = i + 1; j < (bodyItems?.length ?? 0); j++) {
			const nx = bodyItems[j];
			if (nx.type !== "black" || nx.consumedBy !== undefined) break;
			const links = nx.block?.links ?? [], by = new Map();
			for (const l of links) if (host.test(String(l.target ?? ""))) by.set(l.target, (by.get(l.target) ?? "") + String(l.text ?? ""));
			for (const ln of String(nx.text ?? "").split("\n")) {
				const line = this.#foldTitle(ln);
				if (line.length < (c.min_chars ?? 8) || /^https?:/.test(line)) continue;
				for (const [t, w] of by) if (this.#foldTitle(w) === line) map.set(line, t);
			}
		}
		return map;
	};

	/**
	 * IMAGE ALT TEXT + loading="lazy".
	 * A post-fill finisher applied to just-built content-image markup (a
	 * post-replace, so the shared templates and every OTHER consumer of them stay
	 * unchanged): fills the empty alt="" with the asset's title and injects the
	 * loading="lazy" hint.
	 *
	 * WHERE THE TITLE COMES FROM (authority order, as for the acknowledgements):
	 *   1. the VERIFIED iStock API title from the uploaded *_istock-acks.txt
	 *      (run.istockAcks — definitely correct, the developer's stated form)
	 *   2. the URL slug, Title-Cased (the slug IS the official title — the
	 *      rule the acknowledgements already rely on)
	 *   3. nothing derivable → alt stays "" (never invent a description).
	 * Applies uniformly to the Mode-P visible placeholder, the Mode-P
	 * commented-out real reference (the tag the developer copies out), and
	 * the Mode-D direct <img>. loading="lazy" is a FORWARD rule: the gold is
	 * era-mixed because older modules predate it — recorded as an
	 * overrides-gold convention in Subject_Global_Parameters._universal_conventions
	 * (img_alt_lazy), so gold divergences here are intentional.
	 *
	 * @param {string} html - the just-built image markup (may be a comment)
	 * @param {string} url - the asset reference URL ("" when none)
	 * @param {string|null} istockId - the iStock id from the URL, when present
	 * @param {ConversionRun} run - the run (run.istockAcks = verified titles)
	 * @returns {string} the markup with alt filled + loading="lazy" injected
	 * Data flag: elements.image_attrs (alt_from_reference / loading_lazy).
	 * Env toggle: IMGATTRS_OFF (reverts BOTH — alt stays "", no loading).
	 */
	/**
	 * THE iSTOCK IMAGE ADDRESS NAMES ITS ASSET. A writer often pastes iStock's image-FILE address
	 * (media.istockphoto.com/id/<id>/<kind>/<slug>.jpg) instead of the asset PAGE address
	 * (istockphoto.com/<kind>/<slug>-gm<id>-…); both carry the same asset id and title slug. The file
	 * form is rewritten to the page form, so the id that names the file (iStock-<id>.jpg) and the slug
	 * that gives its alt are read by the same patterns as every other iStock link. Any other address is
	 * returned unchanged. Data image.istock_cdn_form {pattern, canonical}; env ISTOCKCDN_OFF.
	 *
	 * @param {string} url
	 * @returns {string}
	 */
	static CanonicalStockUrl(url) {
		const cfg = DataService.Data.EmitTemplates.image?.istock_cdn_form;
		if (!url || !cfg || cfg.enabled === false) return url;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "ISTOCKCDN_OFF"]) return url;
		const m = String(url).match(new RegExp(cfg.pattern, "i"));
		return m ? Utils.FillTemplate(cfg.canonical, { id: m[1], kind: m[2].toLowerCase(), slug: m[3].toLowerCase() }) : url;
	};

	static FinishImg(html, url, istockId, run) {
		const cfg = DataService.Data.EmitTemplates.elements?.image_attrs;
		if (!cfg || cfg.enabled === false) return html;
		if (typeof process !== "undefined" && process.env && process.env.IMGATTRS_OFF) return html;
		let s = String(html);
		if (cfg.alt_from_reference !== false) {
			let title = (istockId && run?.istockAcks?.get(istockId)?.title) || null;
			if (!title && url) {
				const rx = DataService.Data.AcksFormats?.extraction_regexes?.istock_slug_from_url;
				const st = DataService.Data.AcksFormats?.istock_slug_title ?? {};
				let clean = url;
				try { clean = decodeURIComponent(url); } catch { /* keep raw on bad escapes */ }
				const slug = rx ? Utils.Fold(clean).replace(/\s+/g, "-").match(new RegExp(rx))?.[1] : null;
				if (slug) title = Utils.TitleCaseWords(slug.split("-").filter(Boolean),
					st.special_tokens ?? {}, st.lowercase_small_words ?? []);
			}
			if (title) s = s.replace(/alt=""/g, `alt="${Utils.EscapeHtml(title)}"`);
		}
		if (cfg.loading_lazy !== false) {
			s = s.replace(/<img class="img-fluid"(?![^>]*loading=)/g, '<img class="img-fluid" loading="lazy"');
		}
		return s;
	};

	/**
	 * THE WRITER'S PASTED PICTURE named by an image line's words («pasted:<name>», the extractor's token for a picture pasted
	 * into the Word file — Input_Doc_Rules.pasted_pictures). Returns the run's registry record { name, bytes, sha, alt } or null.
	 */
	static PastedPicture(text, run) {
		const cfg = DataService.Data.InputDocRules?.pasted_pictures;
		// files only, the lines exist in table cells alone (files_only.place_in_cells; env PASTEDCELLPIC_OFF)
		if (!cfg || (cfg.enabled === false && !DocxExtractor.PlaceInCells(cfg)) || !run?.pastedPictures) return null;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "PASTEDPIC_OFF"]) return null;
		const m = new RegExp(cfg.token_pattern ?? "^pasted:(\\S+)$", "i").exec(String(text ?? "").trim());
		if (!m) return null;
		return run.pastedPictures.get(m[1]) ?? null;
	};

	/**
	 * The same picture reached through a widget's derived FILENAME (the builders slug an image line's words into
	 * «<slug>.jpg» before they render): the record whose token slugs to that filename, or null.
	 */
	static PastedBySlug(filename, run) {
		const cfg = DataService.Data.InputDocRules?.pasted_pictures;
		if (!cfg || (cfg.enabled === false && !DocxExtractor.OwnPictures(cfg)) || !run?.pastedPictures || !filename) return null;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "PASTEDPIC_OFF"]) return null;
		const want = String(filename).toLowerCase();
		if (want.indexOf("pasted") < 0) return null;
		for (const rec of run.pastedPictures.values()) {
			const slug = `${Utils.Slugify("pasted:" + rec.name) || "image"}.jpg`.toLowerCase();
			if (slug === want) return rec;
		}
		return null;
	};

	/**
	 * The pasted picture's markup (Emit_Templates.image.pasted — the finished page's <img class="img-fluid" loading="lazy">),
	 * and its file registered ONCE on the run's outputs as images/<name> (binary bytes; the zip writer and the batch build
	 * write it as it is).
	 */
	static PastedImg(rec, run) {
		const tpl = DataService.Data.EmitTemplates.image?.pasted;
		const html = Utils.FillTemplate(tpl?.visible ?? "<img class=\"img-fluid\" loading=\"lazy\" src=\"images/{filename}\" alt=\"{alt}\">",
			{ filename: rec.name, alt: Utils.EscapeHtml(rec.alt ?? "") });
		rec.admitted = true;   // the file ships (ShipAdmittedPictures, after the pages — the outputs stay pages-first)
		return html;
	};

	/**
	 * THE PICTURE THE WRITER PASTED UNDER THEIR NOTE SITS UNDER THE NOTE (Input_Doc_Rules.pasted_pictures.files_only
	 * .include_after_red.place_on_page; env PASTEDAFTERREDPLACE_OFF). A picture-only paragraph right after a mostly red one is
	 * the writer showing the designer what the note asks for; before the page's notes are tidied (so the picture follows its
	 * own note, and the notes after it are not joined to it), the red Writers Note that carries the words the picture follows (the registry's where.after, its first match_chars characters, folded) gets the
	 * picture straight after it — the Word document's order — as the pasted picture's <img> (PastedImg; its file ships in
	 * images/). A note inside an un-built hand-off box is never used, and a picture whose note is not on the page (a marker the
	 * page structure consumed, a note another rule rewrote) stays a file listed in the interactives file. Each picture is
	 * placed once, on the first page whose note matches; the placed ones leave that list (PastedFilesList).
	 *
	 * @param {string} html - the assembled page
	 * @param {ConversionRun} run - the current run (its pasted-picture registry)
	 * @returns {string} the page, with each matching picture after its note
	 */
	/** Does a picture request say only that a picture goes here and how it is placed («[Insert images to the LHS of the text]»)? (image.empty_twin) */
	static BareRequest(words) {
		const et = DataService.Data.EmitTemplates.image?.empty_twin;
		if (!et || et.enabled === false || (typeof process !== "undefined" && process.env && process.env[et.env ?? "EMPTYTWIN_OFF"])) return false;
		return !/\p{L}/u.test(String(words ?? "").replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, " ").replace(new RegExp(et.layout_words, "gi"), " "));
	}

	/** The picture tag of a request with no address, marked with the request's words (image.empty_twin). */
	static MarkTwin(img, words) {
		const et = DataService.Data.EmitTemplates.image?.empty_twin;
		if (!et || et.enabled === false || (typeof process !== "undefined" && process.env && process.env[et.env ?? "EMPTYTWIN_OFF"])) return img;
		const q = String(words ?? "").replace(/\u{1f534}?\[\/?RED TEXT\]\u{1f534}?/gu, " ").replace(/\s+/g, " ").trim();
		return String(img).replace(/\s*\/?>$/, ` data-cv2-na="${Utils.EscapeHtml(q)}" />`);
	}

	static PlaceNotePicturesAndTwins(html, run) { return this.PlaceWordPictures(this.PlaceNotePictures(this.DropEmptyTwins(html, run), run), run); }

	/**
	 * THE PICTURE THE WRITER PASTED UNDER THEIR WORDS SITS UNDER THOSE WORDS (Input_Doc_Rules.pasted_pictures.files_only
	 * .place_after_words; env PASTEDWORDPIC_OFF). A picture on a line of its own after a learner's line is placed straight after
	 * that line, when the line stands once on the page and nothing is shown there already. A still of a video, a button's icon, a
	 * row of faces and a picture beside an address or a request stay on the interactives file's list.
	 */
	static PlaceWordPictures(html, run) {
		const cfg = DataService.Data.InputDocRules?.pasted_pictures, c = cfg?.files_only?.place_after_words;
		if (!c || c.enabled === false || !run?.pastedPictures || !html || (typeof process !== "undefined" && process.env && process.env[c.env ?? "PASTEDWORDPIC_OFF"])) return html;
		const RED = /\u{1f534}?\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}?/gu, re = (k) => new RegExp(c[k], "iu");
		const fold = (s) => Utils.Fold(String(s ?? "").replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/[*_]/g, "")).replace(/^\s*(?:[•▪●]|\d{1,2}[.)])\s*/u, "").replace(/[^\p{L}\p{N}]+/gu, "");
		const words = (s) => fold(String(s ?? "").split("\n").filter((l) => l.trim()).at(-1)?.replace(RED, " ").replace(/\[LINK:[^\]]*\]/g, " "));
		// a video's own still (a JPEG of the size the video site gives it) shows where a video goes, not a picture
		const still = (r) => { const b = r.bytes; if (!b || b[0] !== 0xff || b[1] !== 0xd8) return false; for (let i = 2; i + 8 < b.length;) { if (b[i] !== 0xff) { i++; continue; } const k = b[i + 1]; if (k >= 0xc0 && k <= 0xc3) return c.video_still.includes(((b[i + 7] << 8) | b[i + 8]) + "x" + ((b[i + 5] << 8) | b[i + 6])); i += 2 + ((b[i + 2] << 8) | b[i + 3]); } return false; };
		const recs = [...run.pastedPictures.values()].filter((r) => r.admitted && !r.afterRed && !r.placed && !r.inCell && r.uses === 1 && !still(r) && r.where?.raw && !/\u{1f534}|\[/u.test(String(r.where.own ?? ""))
			&& !re("not_after").test(r.where.raw) && !re("not_before").test(String(r.where.next ?? "")) && words(r.where.raw).length >= c.min_chars).sort((x, y) => (x.order ?? 0) - (y.order ?? 0));
		const bi = recs.length ? html.indexOf("<div id=\"body\"") : -1;
		if (bi < 0) return html;
		const fi = html.indexOf("<div id=\"footer\"", bi), end = fi < 0 ? html.length : fi, spans = [];
		for (const h of html.matchAll(new RegExp("<div class=\"[^\"]*\\b(?:" + c.not_inside + ")\\b[^\"]*\"", "g"))) {
			const dv = /<(\/?)div\b[^>]*>/g; dv.lastIndex = h.index; let d = 0, x;
			while ((x = dv.exec(html)) !== null) { d += x[1] ? -1 : 1; if (d === 0) { spans.push([h.index, x.index + x[0].length]); break; } }
		}
		const lines = [], tag = /<(p|li|h[1-6])\b([^>]*)>([\s\S]*?)<\/\1>/g; tag.lastIndex = bi; let m;
		while ((m = tag.exec(html)) !== null && m.index < end) if (!/cv2-note/.test(m[2])) lines.push({ name: m[1], close: m.index + m[0].length - m[1].length - 3, at: m.index + m[0].length, start: m.index, text: fold(m[3]) });
		const byAt = new Map();
		for (const r of recs) {
			const w = words(r.where.raw), nx = fold(String(r.where.next ?? "").replace(RED, " ")).slice(0, 30);
			let hit = lines.map((x, i) => i).filter((i) => lines[i].text === w || (w.length > 40 && lines[i].text.endsWith(w)));
			if (hit.length > 1) hit = hit.filter((i) => nx.length > 5 && lines[i + 1]?.text.startsWith(nx));
			if (hit.length !== 1) continue;
			const x = lines[hit[0]], y = lines[hit[0] + 1];
			if (spans.some(([a, z]) => x.start >= a && x.start < z) || /<div crumb="[^"]*">\s*$/.test(html.slice(0, x.start).slice(-60))) continue;
			// something is shown there already
			if (/<img\b|<iframe\b|cv2-interactive/.test(html.slice(x.close, y && y.start - x.at < 4000 ? y.start : Math.min(end, x.at + 400)))) continue;
			const last = x.name === "li" ? /^\s*<\/(?:ul|ol)>/.exec(html.slice(x.at)) : null, panel = /<div class="accHead">\s*$/.test(html.slice(0, x.start).slice(-60)) ? /^\s*<\/div>\s*<div class="accContent">/.exec(html.slice(x.at)) : null, at = last || panel ? x.at + (last ?? panel)[0].length : x.name === "li" ? x.close : x.at;
			r.placed = true;
			if (!byAt.has(at)) byAt.set(at, []);
			// Word's own guess at what a picture shows is not its description
			byAt.get(at).push(this.PastedImg(re("no_alt").test(String(r.alt ?? "")) ? { ...r, alt: "" } : r, run));
		}
		for (const at of [...byAt.keys()].sort((a, b) => b - a)) html = html.slice(0, at) + "\n" + byAt.get(at).join("\n") + html.slice(at);
		if (byAt.size) run.AddNote?.("info", "MediaBuilder", `${[...byAt.values()].flat().length} pasted picture(s) placed after the writer's words they follow (place_after_words).`);
		return html;
	}

	static PlaceNotePictures(html, run) {
		const cfg = DataService.Data.InputDocRules?.pasted_pictures;
		if (!cfg || !run?.pastedPictures || !html || !DocxExtractor.PlaceAfterRed(cfg)) return html;
		const pl = cfg.files_only.include_after_red.place_on_page;
		const fold = (s) => Utils.Fold(String(s ?? "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " ")
			.replace(/&#39;/g, "'").replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
			.replace(/[\[\]]/g, " "));
		const minChars = pl.min_chars ?? 12, matchChars = pl.match_chars ?? 40;
		const pm = DataService.Data.BoundaryBank?._meta?.opener_rule?.placed_media;   // its note stands without the «[Interactive]» mark
		const placed = !!pm && pm.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[pm.env ?? "PLACEDMEDIA_OFF"]);
		const recs = [...run.pastedPictures.values()]
			.filter((r) => r.admitted && r.afterRed && !r.placed && r.where)
			.map((r) => ({ r, key: fold(r.where.after).slice(0, matchChars).trim(), bare: placed ? fold(String(r.where.after).replace(/^\W*interactive\s*\]\s*(?=\S)/i, "")).slice(0, matchChars).trim() : "" }))
			.filter((x) => x.key.length >= minChars)
			.sort((x, y) => (x.r.order ?? 0) - (y.r.order ?? 0));
		if (!recs.length) return html;
		const bi = html.indexOf("<div id=\"body\"");
		if (bi < 0) return html;
		const fi = html.indexOf("<div id=\"footer\"", bi);
		const end = fi < 0 ? html.length : fi;
		// the un-built hand-off boxes on the page: a note inside one is the box's raw content, never a place for a picture
		const spans = [];
		for (const h of html.matchAll(/<div class="cv2-interactive[^"]*"/g)) {
			const re = /<(\/?)div\b[^>]*>/g; re.lastIndex = h.index; let d = 0, x;
			while ((x = re.exec(html)) !== null) { d += x[1] ? -1 : 1; if (d === 0) { spans.push([h.index, x.index + x[0].length]); break; } }
		}
		// a number is read whole («media item 7» is not «media item 78»), and a note of what a built set left out is no place for a picture (not_after; env NOTEPICPLACE_OFF)
		const na = pl.not_after, naOn = na && na.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[na.env ?? "NOTEPICPLACE_OFF"]);
		const holds = (t, k) => { for (let i = t.indexOf(k); i >= 0; i = t.indexOf(k, i + 1)) if (!naOn || !/\d$/.test(k) || !/\d/.test(t[i + k.length] ?? "")) return true; return false; };
		const notes = [];
		const noteRe = /<p\b[^>]*class="[^"]*\bcv2-note\b[^"]*"[^>]*>([\s\S]*?)<\/p>/g;
		noteRe.lastIndex = bi;
		let m;
		while ((m = noteRe.exec(html)) !== null && m.index < end) {
			if (spans.some(([a, z]) => m.index >= a && m.index < z)) continue;
			if (naOn && new RegExp(na.note_pattern, "i").test(m[1])) continue;
			notes.push({ start: m.index, at: m.index + m[0].length, text: fold(m[1]) });
		}
		if (!notes.length) return html;
		const byAt = new Map();
		for (const { r, key, bare } of recs) {
			let k = notes.findIndex((x) => holds(x.text, key));
			if (k < 0 && bare.length >= minChars) k = notes.findIndex((x) => holds(x.text, bare));
			if (k < 0) continue;
			// one Word paragraph the page split into notes (a link between its words): the picture follows the last of them —
			// the next note right after this one whose opening words are still the paragraph's words
			const ctx = fold(r.where.after);
			while (k + 1 < notes.length && !html.slice(notes[k].at, notes[k + 1].start).trim()) {
				const head = notes[k + 1].text.replace(/^(?:writers note|designer\/developer to do|red flag)\s*:\s*/, "").slice(0, minChars).trim();
				if (head.length < minChars || !ctx.includes(head)) break;
				k++;
			}
			const n = notes[k];
			r.placed = true;
			if (!byAt.has(n.at)) byAt.set(n.at, []);
			byAt.get(n.at).push(this.PastedImg(r, run));
		}
		if (!byAt.size) return html;
		let out = html;
		for (const at of [...byAt.keys()].sort((a, b) => b - a)) out = out.slice(0, at) + "\n" + byAt.get(at).join("\n") + out.slice(at);
		run.AddNote?.("info", "MediaBuilder", `${[...byAt.values()].flat().length} pasted picture(s) placed after the writer's note they follow (include_after_red.place_on_page).`);
		return out;
	};

	/**
	 * FILES-ONLY mode (Input_Doc_Rules.pasted_pictures.files_only; env PASTEDFILES_OFF): the admitted pictures, in the order the
	 * document holds them, for the interactives file's list — [] when the picture lines are placed on the pages (they are the
	 * list) or the rule is off.
	 */
	static PastedFilesList(run) {
		const cfg = DataService.Data.InputDocRules?.pasted_pictures;
		const fo = cfg?.files_only;
		if (!cfg || cfg.enabled !== false || !fo || fo.enabled === false || !run?.pastedPictures) return [];
		const envOn = (name) => typeof process !== "undefined" && process.env && process.env[name];
		if (envOn(cfg.env ?? "PASTEDPIC_OFF") || envOn(fo.env ?? "PASTEDFILES_OFF")) return [];
		return [...run.pastedPictures.values()].filter((r) => r.admitted && !r.placed && !r.inCell).sort((x, y) => (x.order ?? 0) - (y.order ?? 0));   // a placed picture is on its page
	};

	/**
	 * Every ADMITTED pasted picture's file, pushed once onto the run's outputs as images/<name> (binary bytes; the zip writer
	 * and the batch build write them as they are) — called once the pages and the manifest are on the outputs, because the
	 * manifest indexes the outputs by page position. A picture inside an un-built widget ships too: the hand-off box names it.
	 */
	static ShipAdmittedPictures(run) {
		if (!run?.pastedPictures || !run.outputs) return 0;
		run.pastedShipped = run.pastedShipped ?? new Set();
		let n = 0;
		for (const rec of run.pastedPictures.values()) {
			if (!rec.admitted || run.pastedShipped.has(rec.name)) continue;
			run.pastedShipped.add(rec.name);
			const mime = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp", svg: "image/svg+xml", webp: "image/webp", tif: "image/tiff", tiff: "image/tiff", emf: "image/emf", wmf: "image/wmf" }[rec.ext] ?? "application/octet-stream";
			run.outputs.push({ filename: "images/" + rec.name, content: rec.bytes, kind: "image", mime });
			n++;
		}
		return n;
	};

	/**
	 * KB CONSTRAINT 52's POSITIVE HALF ON EVERY IMAGE:
	 * "for an iStock image, the preferred alt value is the iStock/Getty API image name — the descriptive title carried
	 * in the supplied iStock acknowledgements file or recoverable from the iStock link".
	 *
	 * WHY. FinishImg fills the alt on the content-image path, where the URL is at hand. The widget-internal images
	 * (InteractiveBuilder.#assetImage) follow the same rule, but that point sees only the filename, so the slug fallback
	 * never fires there — many iStock images whose title IS recoverable from the module's own link (flipCard, carousel,
	 * activity, speechBubble, accordion …) would ship `alt=""`, while the gold fills most of its iStock alts.
	 *
	 * THE RULE, once per page, LAST: every `<img … alt="">` (the Mode-P placeholder, the commented-out reference and a
	 * Mode-D image alike) whose tag names `iStock-<id>` takes FinishImg's title for that id — the VERIFIED
	 * *_istock-acks.txt title, else the Title-Cased slug of the id's URL found anywhere in the module (the Media List
	 * items, the Writers Template blocks). An id with no URL and no verified title keeps "" (never invent a
	 * description); a non-iStock image is never touched; "stock photo" never reaches an alt (c52's negative half).
	 * Data elements.image_attrs.widget_alt_postpass {enabled, env WIDGETALT_OFF}.
	 *
	 * @param {string} html - one finished page
	 * @param {ConversionRun} run - the run (istockAcks, mediaItems, wtBlocks)
	 * @returns {string} the page with every derivable iStock alt filled
	 */
	static FillWidgetAlts(html, run) {
		const base = DataService.Data.EmitTemplates.elements?.image_attrs;
		const cfg = base?.widget_alt_postpass;
		if (!base || base.enabled === false || !cfg || cfg.enabled === false) return html;
		if (typeof process !== "undefined" && process.env && (process.env[cfg.env ?? "WIDGETALT_OFF"] || process.env.IMGATTRS_OFF)) return html;
		const titles = this.#istockAltMap(run, cfg);
		if (!titles.size) return html;
		return String(html).replace(/<img\b[^>]*>/g, (tag) => {
			if (!/\balt=""/.test(tag)) return tag;
			const id = tag.match(/iStock-(\d{6,10})/)?.[1];
			const title = id ? titles.get(id) : null;
			return title ? tag.replace(/\balt=""/, `alt="${Utils.EscapeHtml(title)}"`) : tag;
		});
	}

	/** {iStock id → alt title} for the module (cached on the run): verified acks title > URL-slug title. */
	static #istockAltMap(run, cfg) {
		if (run && run._altMap) return run._altMap;
		const map = new Map();
		const rx = DataService.Data.AcksFormats?.extraction_regexes ?? {};
		const st = DataService.Data.AcksFormats?.istock_slug_title ?? {};
		const strip = new RegExp(cfg.strip_pattern ?? "[\\s.,\\-–—]*\\bstock\\s+(?:photo|image|vector|illustration|video)s?\\b.*$", "i");
		const urls = [];
		for (const m of (run?.mediaItems ?? [])) if (m?.url) urls.push(String(m.url));
		let blob = "";
		try { blob = JSON.stringify(run?.wtBlocks ?? []); } catch { blob = ""; }
		for (const u of blob.match(/https?:\/\/(?:www\.)?istockphoto\.com\/[^\s"\\\]<>)]+/gi) ?? []) urls.push(u);
		// iStock's image-file addresses, in the page form (CanonicalStockUrl; unchanged when ISTOCKCDN_OFF)
		for (const u of blob.match(/https?:\/\/media\.istockphoto\.com\/[^\s"\\\]<>)]+/gi) ?? []) {
			const c = this.CanonicalStockUrl(u);
			if (c !== u) urls.push(c);
		}
		for (const url of urls) {
			let clean = url;
			try { clean = decodeURIComponent(url); } catch { /* keep raw on bad escapes */ }
			clean = Utils.Fold(clean).replace(/\s+/g, "-");
			const id = clean.match(new RegExp(rx.istock_id_from_url ?? "gm-?(\\d{6,10})"))?.[1];
			if (!id || map.has(id)) continue;
			let title = run?.istockAcks?.get(id)?.title ?? null;
			if (!title && rx.istock_slug_from_url) {
				const slug = clean.match(new RegExp(rx.istock_slug_from_url))?.[1] ?? null;
				if (slug) title = Utils.TitleCaseWords(slug.split("-").filter(Boolean), st.special_tokens ?? {}, st.lowercase_small_words ?? []);
			}
			title = title ? String(title).replace(strip, "").trim() : "";
			if (title) map.set(id, title);
		}
		// ids named only in a verified acks file (no link in the module) still carry their verified title
		if (run?.istockAcks?.forEach) run.istockAcks.forEach((v, id) => {
			if (!map.has(id) && v?.title) { const t = String(v.title).replace(strip, "").trim(); if (t) map.set(id, t); }
		});
		if (run) run._altMap = map;
		return map;
	}

	/**
	 * Video/audio emitter. A YouTube URL becomes the site's standard embed
	 * form; any other URL becomes a generic iframe; an audio tag becomes the
	 * audio player. A writer's own timing/editing note near the media (e.g.
	 * "edit to start at 0:45") stays visible as a red flag note right next to
	 * the embed — that note is meant for the developer, not the learner, but
	 * it still needs to be SEEN by whoever finishes the page, so it is never
	 * silently dropped.
	 *
	 * @param {Object} it - the current content item (the [video]/[audio] tag)
	 * @param {Object[]} bodyItems - the page's flat list of content items (see gatherFollowing)
	 * @param {number} i - this item's index within bodyItems
	 * @param {"video"|"audio"} kind - which kind of media element this is
	 * @param {ConversionRun} run - the current conversion run
	 * @param {TagNormaliser} [norm] - the run's normaliser (renders the hyperlinked lead)
	 * @returns {string[]} the rendered HTML fragments — the embed/player
	 *          markup, plus any caption text found after it
	 */
	static media(it, bodyItems, i, kind, run, norm) {
		const tpl = DataService.Data.EmitTemplates;
		const acks = DataService.Data.AcksFormats.extraction_regexes;
		const out = [];
		const gathered = this.gatherFollowing(it, bodyItems, i);
		// Also search the element's OWN raw it.text for a video URL — a writer sometimes
		// types the URL directly INSIDE the tag's own red span itself (e.g. "[Embed video]
		// edit to start at ... https://youtu.be/..."), so it won't show up in blackAfter, in
		// a captured hyperlink, or in a following black item, the three sources checked
		// above. Data flag: elements.media_url_in_text. Env toggle: MEDIAURLTEXT_OFF. (The
		// surrounding instruction text itself stays OUT of `rest` below, which is built only
		// from `gathered`/the element's own trailing text — so the timing note isn't
		// re-rendered as if it were ordinary caption text.)
		const _urlInTextOn = (tpl.elements?.media_url_in_text?.enabled !== false)
			&& !(typeof process !== "undefined" && process.env && process.env.MEDIAURLTEXT_OFF);
		const _re = /https?:\/\/[^\s\]\)"<>]+/;
		// The FOLLOWING-LINE HYPERLINK source (as in ENGS404): the
		// WT authors "[insert video]" on its own line with the video as a TITLE-ANCHORED
		// hyperlink on the NEXT black line ("Pixar in a Box… - YouTube" → the URL lives in
		// the docx hyperlink, not the visible text — the image title-line class on the media path).
		// gatherFollowing above already absorbed that line's TEXT; this reads the same
		// following-black range's first hyperlink TARGET. Data elements.media_url_in_text
		// .following_link (default on); env MEDIAFOLLOWLINK_OFF.
		let followLink, followLinkLine;
		if ((tpl.elements?.media_url_in_text?.following_link ?? true)
			&& !(typeof process !== "undefined" && process.env && process.env.MEDIAFOLLOWLINK_OFF)) {
			for (let j = i + 1; j < bodyItems.length; j++) {
				const next = bodyItems[j];
				if (next.type !== "black") break;
				if (next.block?.links?.[0]?.target) {
					followLink = next.block.links[0].target;
					followLinkLine = String(next.text ?? "").trim();   // the reference line itself
					break;
				}
			}
		}
		// Seam B of elements.external_link_video_embed: a [video]/[embed] element
		// with NO url of its own whose next unconsumed item is a url-only [link]-family TAG
		// item carrying a VIDEO url ("[embed video with image and play button]" then
		// "[link] https://www.youtube.com/watch?v=…" — HIS1006/HIS1008) takes that url and
		// consumes the item, exactly as the following-link rule takes a following BLACK reference line.
		// Without it the element would print a "no URL" note and the link would ship as a button;
		// the gold embeds the video. Env LINKVID_OFF turns it off.
		let linkTagUrl;
		if (!it._mediaUrl && !(it.block?.links?.[0]?.target) && !gathered.match(_re) && !followLink && kind === "video") {
			const hit = this.FollowingVideoLinkTag(bodyItems, i, tpl);
			if (hit) { linkTagUrl = hit.url; hit.item._consumed = true; }
		}
		// the address the writer typed in RED on the next line («[video] <title>» then a red «https://www.youtube.com/…»)
		// — a line the page never shows: the video takes it and consumes the line
		// (elements.media_request_before_media.red_address_line; env MEDIAREDADDR_OFF)
		let redAddrUrl;
		if (!it._mediaUrl && !(it.block?.links?.[0]?.target) && !gathered.match(_re) && !followLink && !linkTagUrl && kind === "video"
			&& !(_urlInTextOn && String(it.text || "").match(_re)) && !this.ItemOwnLink(it, kind)) {
			const hit = this.#nextRedAddress(bodyItems, i, tpl);
			if (hit) { redAddrUrl = hit.url; hit.item._consumed = true; }
		}
		// it._mediaUrl: the URL a caller has already judged to be this element's own (the media-item video route)
		const url = it._mediaUrl
			?? this.ItemOwnLink(it, kind)
			?? it.block?.links?.[0]?.target
			?? gathered.match(_re)?.[0]
			?? followLink
			?? linkTagUrl
			?? (_urlInTextOn ? String(it.text || "").match(_re)?.[0] : undefined)
			?? redAddrUrl
			// a numbered tag («[Item 1] [Video] <title>») with no address of its own takes its Media List row's
			// (elements.media_list_item_row; env MLITEMROW_OFF) — read last, after every address on the page; an
			// address the page cannot embed is kept for the developer's flag below (it._mlRowUrl), not framed
			?? this.#mediaListRowEmbedUrl(it, kind, run)
			?? "";

		let builtVideoEmbed = false;
		let audioNamedInText = false;   // the audio player took its file name from the writer's words after the tag
		// THE AUDIO ANIMATION IS A VIDEO: an audio-resolved tag whose own words name an animation («[Audio animation]») is
		// the audiovisual team's animation video — the video embed when a YouTube / Vimeo address is found, otherwise the
		// video frame shell and a developer To Do (never an empty audio player). Data elements.audio_animation; env
		// AUDIOANIM_OFF.
		const aa = tpl.elements?.audio_animation;
		const animation = kind === "audio" && !!aa && aa.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[aa.env ?? "AUDIOANIM_OFF"])
			&& new RegExp(aa.tag_pattern ?? "\\banimation\\b", "i").test(String(it.text ?? ""));
		if (animation) {
			const videoId = url.match(new RegExp(acks.youtube_id))?.[1] ?? null;
			if (videoId) {
				let embed = Utils.FillTemplate(tpl.video.youtube, { videoId, params: "" });
				if (run.conventions?.videoHost === "youtube") embed = embed.replace("youtube-nocookie.com", "youtube.com");
				out.push(this.#applyVideoIcon(embed, run));
			} else if (url && new RegExp(aa.video_pattern ?? "youtu\\.?be|youtube\\.com|vimeo\\.com", "i").test(url)) {
				out.push(this.#applyVideoIcon(Utils.FillTemplate(tpl.video.generic_iframe, { url: Utils.EscapeHtml(url) }), run));
			} else {
				const tag = (String(it.text ?? "").match(/\[[^\]]*\]/) ?? [String(it.text ?? "").trim()])[0].replace(/\s+/g, " ");
				const link = url ? Utils.FillTemplate(aa.link_text ?? " The writer's link: {url}", { url }) : "";
				out.push(Utils.FillTemplate(tpl.red_flag.todo_form, { text: Utils.EscapeHtml(Utils.FillTemplate(aa.todo_text ?? "{tag}{link}", { tag, link })) }));
				out.push(aa.frame);
			}
		} else if (kind === "audio") {
			let file = url.split("/").pop() || tpl.audio.default_filename;
			// the address names no sound file (a share link) but the writer's own words after the tag are the file's name
			// («Mara-audio (1).mp3»): the player takes that name — a download's « (1)» copy mark dropped — and the words are
			// not repeated under it. Data audio.filename_from_text; env AUDIOFILETEXT_OFF.
			const ft = tpl.audio.filename_from_text;
			if (ft && ft.enabled !== false && !/\.\w{2,4}$/.test(file)
				&& !(typeof process !== "undefined" && process.env && process.env[ft.env ?? "AUDIOFILETEXT_OFF"])) {
				const named = String(it.blackAfter ?? "").replace(/[*_]+/g, "").trim().match(new RegExp(ft.pattern, "i"));
				if (named) {
					file = named[0].replace(new RegExp(ft.copy_mark_pattern ?? "\\s*\\(\\d+\\)(?=\\.\\w+$)"), "").trim();
					audioNamedInText = true;
				}
			}
			// the request that names no file is the compact audio button in the groups whose human build uses it
			// (audio.request_button; env AUDIOREQBTN_OFF)
			const rb = tpl.audio.request_button;
			const noFile = !/\.\w{2,4}$/.test(file) || file === tpl.audio.default_filename;
			if (noFile && rb && rb.enabled !== false
				&& !(typeof process !== "undefined" && process.env && process.env[rb.env ?? "AUDIOREQBTN_OFF"])
				&& (rb.groups ?? []).includes(this.#moduleGroup(run))) {
				out.push(rb.form);
			} else {
				out.push(Utils.FillTemplate(tpl.audio.form, {
					filename: Utils.EscapeHtml(/\.\w{2,4}$/.test(file) ? file : tpl.audio.default_filename),
					title: "",
				}));
			}
		} else {
			const videoId = url.match(new RegExp(acks.youtube_id))?.[1] ?? null;
			// THE SHORTS FORM BY SERIES (elements.video_shorts_form; env VIDEOSHORT_OFF): a youtube.com/shorts/ address in a module of a
			// listed series ships the corpus youtubeShort 1×1 form — read from the carousel media_table block, the one source the
			// table and slide paths already use (the CHFUN golds, HPRE301, PHE1007, PWY1008, the OS modules, SSOG103, BLL250 ship it;
			// the XDLS / XGF / SC golds keep the 16:9 frame, so their series are not listed). No icon: the gold's Shorts carry none.
			const sf = tpl.elements?.video_shorts_form, mtS = tpl.interactive_builders?.carousel?.media_table ?? {};
			const shortsForm = !!videoId && !!sf && sf.enabled !== false && !!mtS.shorts_embed
				&& !(typeof process !== "undefined" && process.env && process.env[sf.env ?? "VIDEOSHORT_OFF"])
				&& new RegExp(mtS.shorts_id_re ?? "youtube\\.com/shorts/([\\w-]{11})", "i").test(url)
				&& (sf.series ?? []).some((p) => String(run?.moduleCode ?? "").toUpperCase().startsWith(String(p).toUpperCase()));
			if (shortsForm) {
				out.push(Utils.FillTemplate(mtS.shorts_embed, { videoId }));
				builtVideoEmbed = true;
			} else if (videoId) {
				let embed = Utils.FillTemplate(tpl.video.youtube, { videoId, params: this.#timeParams(it, bodyItems, i, run, videoId) });
				if (run) (run._timeParamsIds ??= new Set()).add(videoId);   // the page post-pass leaves this id alone
				// the embed HOST follows the module's group convention
				// (Html_Convention_Registry; global default is nocookie)
				if (run.conventions?.videoHost === "youtube") {
					embed = embed.replace("youtube-nocookie.com", "youtube.com");
				}
				out.push(this.#applyVideoIcon(embed, run));
				builtVideoEmbed = true;
			} else if (url && this.#loginWall(url)) {
				// a login-walled address (the audiovisual team's SharePoint draft, or the request document itself) is the
				// developer's record, not a learner frame: the red flag naming the line and the address, over the empty
				// frame shell (elements.video_login_wall and its document_hosts; env VIDLOGINWALL_OFF / VIDLOGINWALLDOC_OFF)
				const lw = tpl.elements.video_login_wall;
				out.push(this.MediaListRowFlag(it, run, url, undefined, this.#loginWall(url).flag ?? lw.flag));
				const shell = lw.shell ?? '<div class="videoSection ratio ratio-16x9">\n<iframe></iframe>\n</div>';
				out.push(this.#loginWall(url).icon ? this.#applyVideoIcon(shell, run) : shell);
				builtVideoEmbed = true;   // the line's own words (the video's name, its link) are the flag's; the shell stands for the frame
			} else if (url) {
				out.push(this.#applyVideoIcon(Utils.FillTemplate(tpl.video.generic_iframe, { url: Utils.EscapeHtml(url) }), run));
				builtVideoEmbed = true;
			} else {
				// the writer's request about the NEXT video («[please embed video with image and play button]» then «[Video link]
				// <address>») ships as their Writers Note, not as a missing-source flag (elements.media_request_before_media)
				const req = this.#requestBeforeMedia(it, bodyItems, i, kind, run);
				if (req !== null) out.push(...req);
				else if (it._mlRowUrl) out.push(this.MediaListRowFlag(it, run, it._mlRowUrl));
				else out.push(this.NoUrlFlag(it, kind, run));
			}
		}

		// A [video] tag that successfully built a real embed DROPS its own title line
		// (it.blackAfter) from the rendered page — that text is really the video's NAME
		// (its title), which AcksBuilder separately ships in the page's acknowledgements
		// section; the reference site renders ONLY the video embed itself in the body, with
		// no separate title paragraph repeating the name. This drop is scoped carefully: it
		// still KEEPS any genuinely-following, separate prose (for example a later
		// paragraph — with no [body] tag of its own — that gatherFollowing also swept up,
		// such as "Here is an alternative video...") and it keeps ALL text belonging to an
		// AUDIO element (e.g. a transcript/dialogue line), since that text is never just a
		// repeated title. The residue strip (stripMediaResidue below) separately removes the
		// URL itself plus any now-empty or orphaned parenthesis left behind.
		// Data flag: elements.video_embed_title_drop. Env toggle: VIDTITLE_OFF.
		const dropTitleOn = (tpl.elements?.video_embed_title_drop?.enabled !== false)
			&& !(typeof process !== "undefined" && process.env && process.env.VIDTITLE_OFF);
		const own = it.blackAfter ?? "";
		const following = gathered.length > own.length ? gathered.slice(own.length) : "";
		let keepRaw = ((dropTitleOn && kind === "video" && builtVideoEmbed && !it._contextRow) || audioNamedInText) ? following : gathered;
		// THE HYPERLINKED LEAD. When the writer hyperlinked the WHOLE
		// line "[audio] snail, paint, trail, stain, faint, train" to its sound file, the
		// extractor counts the run as red so the tag is seen — but the words after the
		// bracket are CONTENT, exactly what a black run after a red "[audio 1]" is (BLL146),
		// and the element's own span text is not otherwise rendered here. On a block the extractor
		// marked hyperTag, the embedded lead (RenderText of the span) is folded in FRONT of
		// the own/black-after text and the rules above apply unchanged: a built video has
		// already dropped its own text as the title, audio / un-built keep the caption.
		// Scoped to the hyperlinked class: the gold mostly drops a RED-span lead's words, so
		// those stay dropped. Data: elements.media_hyperlinked_lead   Env toggle: MEDIALEAD_OFF
		const hlOn = (tpl.elements?.media_hyperlinked_lead?.enabled !== false)
			&& !(typeof process !== "undefined" && process.env && process.env.MEDIALEAD_OFF);
		let redTail = "";
		if (hlOn && it.block?.hyperTag && !(dropTitleOn && kind === "video" && builtVideoEmbed)) {
			let lead = "";
			try { lead = norm ? (norm.RenderText(String(it.text ?? "")) ?? "") : ""; } catch { lead = ""; }
			// THE WRITER'S RED WORDS AFTER A LINKED TAG: when the line's link covers the bracket tag alone («[audio]» linked, the
			// words after it outside the link), those words are the writer's red words — a Writers Note, never learner text (the
			// gold shows none of them). Data elements.media_hyperlinked_lead.red_tail_note; env MEDIAREDTAIL_OFF.
			const rt = tpl.elements?.media_hyperlinked_lead?.red_tail_note;
			const links = it.block?.links ?? [];
			const tagOnly = !!rt && rt.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[rt.env ?? "MEDIAREDTAIL_OFF"])
				&& links.length > 0 && links.every((l) => !String(l?.text ?? "").replace(/\[[^\]]*\]/g, "").replace(/[\s*_]+/g, ""));
			if (lead && lead.trim()) {
				if (tagOnly) redTail = lead.trim();
				else keepRaw = keepRaw.trim() ? `${lead.trim()}\n${keepRaw}` : lead.trim();
			}
		}
		// When the embed's URL came from a FOLLOWING title-anchored reference line,
		// that line IS the video's title — drop exactly it (the same title-line drop; any
		// other genuinely-following prose is kept untouched).
		if (dropTitleOn && builtVideoEmbed && followLinkLine && url === followLink) {
			keepRaw = keepRaw.split("\n").filter((L) => L.trim() !== followLinkLine).join("\n");
		}
		// THE RECORDING'S WORDS: the words on the line of a numbered audio tag that names no recording («[audio 1] Can
		// we go for a walk?») are the recording's script — a Writers Note, not learner text; the lines after it stay
		// (audio.script_note; env AUDIOSCRIPT_OFF)
		let scriptNote = "";
		const sn = tpl.audio?.script_note;
		// a line whose links all cover the bracket tag alone reads as unlinked (script_note.linked_tag; env AUDIOSCRIPTLINK_OFF)
		const snl = sn?.linked_tag;
		const snLinks = it.block?.links ?? [];
		const tagOnlyLinks = !!snl && snl.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[snl.env ?? "AUDIOSCRIPTLINK_OFF"])
			&& snLinks.length > 0 && snLinks.every((l) => !String(l?.text ?? "").replace(/\[[^\]]*\]/g, "").replace(/[\s*_]+/g, ""));
		if (kind === "audio" && !animation && sn && sn.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[sn.env ?? "AUDIOSCRIPT_OFF"])
			&& (tagOnlyLinks || (!/\.\w{2,4}$/.test(url.split("/").pop() || "") && !it.block?.hyperTag && !snLinks.length))
			&& (sn.prefixes ?? []).some((p) => String(run?.moduleCode ?? "").startsWith(p))
			&& new RegExp(sn.tag_pattern ?? "^\\s*\\[\\s*audio\\s*\\d+\\s*\\]\\s*$", "i").test(String(it.text ?? ""))
			&& !(i > 0 && bodyItems[i - 1]?.block && bodyItems[i - 1].block === it.block)) {
			const ownLines = String(own).split("\n");
			const first = ownLines[0].trim();
			if (first && /[A-Za-z]/.test(first) && first.length <= (sn.max_chars ?? 200)) {
				scriptNote = first;
				const restOwn = ownLines.slice(1).join("\n");
				keepRaw = restOwn.trim() ? `${restOwn}${following}` : following.replace(/^\n/, "");
			}
		}
		const rest = this.stripMediaResidue(keepRaw);
		// THE LEARNER'S «WATCH …» LINE: a built video's own tag-line words that open with an instruction verb are the
		// learner's line, not the title — kept as a paragraph BEFORE the embed, the address stripped
		// (elements.video_embed_title_drop.instruction_keep; env VIDINSTRKEEP_OFF)
		// Only the tag line's FIRST paragraph is the title: the paragraphs the element's own text carries after a blank line
		// are the content that follows the video, kept after the embed (instruction_keep.later_paragraphs).
		const ik = tpl.elements?.video_embed_title_drop?.instruction_keep;
		if (dropTitleOn && kind === "video" && builtVideoEmbed && ik && ik.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[ik.env ?? "VIDINSTRKEEP_OFF"])) {
			// an emphasis run the writer closed after the address («*Watch this video … https://…*») keeps its closing marker
			const unlink = (s) => this.stripMediaResidue(String(s).replace(/\s*(https?:\/\/[^\s\]\)"<>]+?)([*_]+)(?=\s|$)/g, "$2"));
			const paras = String(own).split(/\n[ \t]*\n/);
			const line = unlink(paras[0]).trim();
			const plain = line.replace(/[*_]/g, "").replace(/^[\s“"'‘]+/, "");
			// (more forms of the learner's line: instruction_keep.more; env VIDWATCHMORE_OFF)
			const mk = ik.more && ik.more.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[ik.more.env ?? "VIDWATCHMORE_OFF"]) ? ik.more : null;
			if (plain && (new RegExp(ik.pattern ?? "^(?:watch|view)\\b", "i").test(plain) || (mk && new RegExp(mk.pattern, "i").test(plain)))) {
				out.unshift(...ListsAndRuns.renderBlackText(line, run, it.block?.links));
			}
			// a later paragraph that is only the writer's lesson label («**LESSON 2**» before the next lesson) is not page text
			const skipRe = ik.later_skip_pattern ? new RegExp(ik.later_skip_pattern, "i") : null;
			const later = ik.later_paragraphs !== false ? paras.slice(1).map((p) => unlink(p).trim())
				.filter((p) => p && !(skipRe && skipRe.test(p.replace(/[*_]/g, "").trim()))).join("\n\n") : "";
			if (later) out.push(...ListsAndRuns.renderBlackText(later, run, it.block?.links));
		}
		// a gathered line that is wholly a titled video link keeps that link (see WholeLineVideoLinks), so the page's
		// video-line pass can build its embed
		const _wl = rest ? this.WholeLineVideoLinks(it._gatheredLinks ?? [], rest) : null;
		const _links = _wl && _wl.merged.length ? [...(it.block?.links ?? []), ..._wl.merged] : it.block?.links;
		if (scriptNote) {
			const note = NotesAndComments.redFlag(Utils.FillTemplate(sn.note_text ?? "Audio script: {words}", { words: scriptNote }), run, "cs");
			if (note) out.push(note);
		}
		if (rest) out.push(...ListsAndRuns.renderBlackText(rest, run, _links));
		if (redTail) { const note = NotesAndComments.redFlag(redTail, run, "cs"); if (note) out.push(note); }   // the writer's red words after the linked tag
		return out;
	};

	/**
	 * Adds a play-button `icon` CSS class to a just-built videoSection embed,
	 * but only for modules belonging to a group the reference site
	 * consistently styles that way.
	 *
	 * WHY THIS EXISTS: the reference site sometimes adds an `icon` class to
	 * its video wrapper to show a play-button overlay, and sometimes doesn't
	 * — but this choice turns out to be a per-SUBJECT/SERIES HOUSE STYLE
	 * decision, not something decided video-by-video. Most modules containing
	 * videos are internally consistent — either ALL their videos use the
	 * icon style, or NONE of them do — which means there is no reliable
	 * per-video rule to discover; the real signal lives at the
	 * subject/series level.
	 *
	 * HOW THE GROUPS ARE DECIDED: a subject/series is only added to the
	 * data-driven `icon_series` / `icon_subject_template` lists (and so gets
	 * the icon style applied) when the reference examples for that group are
	 * OVERWHELMINGLY consistent one way — a large enough sample size, with a
	 * clear majority sharing the same icon-or-plain choice. A group that
	 * doesn't clear that bar is left out of the lists entirely and keeps the
	 * plain (no-icon) default. This method is applied as a simple string
	 * post-replace on the already-fully-built embed HTML (the same technique
	 * used just above for swapping the video host), which is why the shared
	 * video templates — and the widget builders (InteractiveBuilder,
	 * carousels) that reuse those same templates for videos embedded INSIDE
	 * a widget — are left unaffected here; widget-embedded videos take the
	 * icon from the page-level videoIconPostpass below instead.
	 *
	 * @param {string} embed - the already-rendered videoSection embed HTML
	 * @param {ConversionRun} run - the current conversion run (for run.moduleCode,
	 *        used to look up the module's subject/series)
	 * @returns {string} the embed HTML, with the `icon` class added when this
	 *          module's group calls for it, otherwise unchanged
	 * The module's series / subject+template come from
	 * Module_Structure_Index.module_meta (the same lookup PrecedenceResolver
	 * uses elsewhere), with a simple code-prefix-derived series as a
	 * fallback when that data is missing. Data flag: video.icon_rule.
	 * Env toggle: VIDEOICON_OFF (or the data's own enabled:false) disables
	 * this method entirely, so every video embed stays in the plain form.
	 */
	/**
	 * THE WRITER'S CROP TIMES ON A BUILT YOUTUBE EMBED. A writer types where the video should start and stop after its
	 * link («[LINK: …] (0:10- 2:12)», «Start 0.56 Finish 1.40 mins», «Start at 0:23 seconds, cut at 3:22.»); the embed
	 * builds and drops its own words, so the instruction reached no output, while the human build appends it to the
	 * embed's address. ONE crop is read from the tag's own paragraph (addresses removed): a single range, or a start /
	 * finish pair; two ranges, a duration alone or an end before the start give none. Start 0 is omitted.
	 * Data elements.video_time_range; env VIDTIME_OFF.
	 * The red spans that FOLLOW the tag in the same paragraph («[video] <address> 🔴(0.27-3:06)🔴») are read too, up to the
	 * next element tag — next_spans; env VIDTIMENEXT_OFF.
	 * @param {object} it - the video tag's body item
	 * When the tag's own line holds no crop, the ONE crop written in the video's Media List row(s) — matched by the video
	 * id, the row's visible words — is used (media_list_row; env VIDTIMEML_OFF); rows with two different crops give none.
	 * @param {object[]} [bodyItems] - the page's items (for the following spans)
	 * @param {number} [i] - the item's index
	 * @param {ConversionRun} [run] - the run (its mediaItems)
	 * @param {string} [videoId] - the YouTube id (for the Media List row)
	 * @returns {string} the embed address's query («?start=10&amp;end=132») or ""
	 */
	static #timeParams(it, bodyItems, i, run, videoId) {
		const c = DataService.Data.EmitTemplates.elements?.video_time_range;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "VIDTIME_OFF"])) return "";
		const RED = /\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu;
		let raw = `${String(it?.text ?? "")} ${String(it?.blackAfter ?? "")}`;
		const nx = c.next_spans;
		if (nx && nx.enabled !== false && Array.isArray(bodyItems) && Number.isInteger(i) && it?.block
			&& !(typeof process !== "undefined" && process.env && process.env[nx.env ?? "VIDTIMENEXT_OFF"])) {
			for (let j = i + 1; j < bodyItems.length && bodyItems[j]?.block === it.block; j++) {
				const n = bodyItems[j];
				if (n.type === "tag" && n.parse?.primary) break;      // the next element of the paragraph
				raw += ` ${String(n.text ?? "")} ${String(n.blackAfter ?? "")}`;
			}
		}
		const read = (words) => this.#readCrop(words, c);
		let got = read(raw);
		// the crop request on the LINE AFTER the video («[Please crop this video from the beginning to 2.41]», «[Crop: start
		// beginning, end at 0:11]»), when the line itself holds no crop — next_line; env VIDTIMELINE_OFF; the line is consumed
		const nl = c.next_line;
		if (got === null && nl && nl.enabled !== false && Array.isArray(bodyItems) && Number.isInteger(i)
			&& !(typeof process !== "undefined" && process.env && process.env[nl.env ?? "VIDTIMELINE_OFF"])) {
			const hit = this.#nextLineCrop(bodyItems, i, nl, c);
			if (hit) { got = hit.crop; hit.item._consumed = true; }
		}
		// the video's Media List row(s), when the line itself holds no crop — media_list_row; env VIDTIMEML_OFF
		const ml = c.media_list_row;
		if (got === null && videoId && ml && ml.enabled !== false && Array.isArray(run?.mediaItems)
			&& !(typeof process !== "undefined" && process.env && process.env[ml.env ?? "VIDTIMEML_OFF"])) {
			const seen = new Map();
			for (const m of run.mediaItems) {
				if (!String(m?.url ?? "").includes(videoId) && !String(m?.rowText ?? "").includes(videoId)) continue;
				const r = read(m.rowText);
				if (r !== null) seen.set(JSON.stringify(r), r);
			}
			if (seen.size === 1) got = [...seen.values()][0];
		}
		return this.#cropQuery(got);
	}

	/**
	 * The crop request on the line after a video: the next body item (blank lines skipped) that is a red line with no parsed
	 * tag whose words open with the request pattern («[Please crop this video from the beginning to 2.41]»). Returns
	 * { item, crop } — the crop read with #readCrop plus the next-line forms («from the beginning» = start 0; a bare
	 * «to M.SS» = the end) — or null. Data elements.video_time_range.next_line.
	 */
	static #nextLineCrop(bodyItems, i, nl, c) {
		const RED = /\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu;
		const reqRe = new RegExp(nl.request_pattern ?? "^\\[?\\s*(?:please\\s+)?crop\\b", "i");
		for (let j = i + 1; j < bodyItems.length; j++) {
			const nx = bodyItems[j];
			if (!nx) return null;
			if (nx._consumed || nx.consumedBy !== undefined) continue;
			if (nx.type === "black" && !String(nx.text ?? "").trim()) continue;
			if (nx.type !== "tag") return null;
			if (String(nx.blackAfter ?? "").replace(/[\s()[\]]+/g, "")) return null;   // learner words after it: not a bare request
			const words = String(nx.text ?? "").replace(RED, " ").trim();
			// the request's own words decide, however the lexicon parsed the bracket («[Crop: …]» resolves to a closer and vanished)
			if (!reqRe.test(words)) return null;
			let crop = this.#readCrop(words, c);
			if (crop === "multi") return null;
			const fromStart = nl.from_start_pattern && new RegExp(nl.from_start_pattern, "i").test(words);
			if (fromStart) {
				const start = crop && crop.start !== null ? crop.start : 0;
				let end = crop ? crop.end : null;
				if (end === null && nl.to_end_pattern) { const m = words.match(new RegExp(nl.to_end_pattern, "i")); if (m) end = Number(m[1]) * 60 + Number(m[2]); }
				crop = end === null && start === 0 ? null : { start, end };
			}
			return crop ? { item: nx, crop } : null;
		}
		return null;
	}

	/**
	 * One crop from a run of the writer's words (red markers, links and addresses removed): { start, end } (either may be
	 * null), null when none, "multi" when two ranges. Data elements.video_time_range (its patterns and up_to).
	 * @param {string} words - the words to read
	 * @param {object} c - elements.video_time_range
	 * @returns {object|string|null} the crop
	 */
	/** The clip-time query («?start=174&amp;end=198») read from words alone by the video tag's own reader, or ""
	 *  (elements.video_time_range; used by a slide's clip-time line, carousel.clip_time_caption). */
	static CropQueryFromWords(words) {
		const c = DataService.Data.EmitTemplates.elements?.video_time_range;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "VIDTIME_OFF"])) return "";
		return this.#cropQuery(this.#readCrop(words, c));
	}

	static #readCrop(words, c) {
		const RED = /\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu;
		const sec = (m, s) => Number(m) * 60 + Number(s);
		const text = String(words ?? "").replace(RED, " ").replace(/\[LINK:[^\]]*\]/g, " ").replace(/https?:\/\/\S+/g, " ");
		let ranges = [...text.matchAll(new RegExp(c.range_pattern, "gi"))];
		// «starting at 0:07, to 0:22» — a comma before the range's «to» (range_comma; env VIDTIMECOMMA_OFF)
		const rc = c.range_comma;
		if (!ranges.length && rc && rc.enabled !== false && rc.pattern
			&& !(typeof process !== "undefined" && process.env && process.env[rc.env ?? "VIDTIMECOMMA_OFF"])) {
			ranges = [...text.matchAll(new RegExp(rc.pattern, "gi"))];
		}
		// «Please cut off the end of the video from 5:51 to the end» is where the film stops, not where it starts (dialects.from.cut_off; env VIDTIMEFROM_OFF)
		const co = c.dialects?.from;
		if (!ranges.length && co?.cut_off && !(typeof process !== "undefined" && process.env && process.env[co.env ?? "VIDTIMEFROM_OFF"])) { const m = text.match(new RegExp(co.cut_off, "i")); if (m) return { start: null, end: sec(m[1], m[2]) }; }
		if (ranges.length > 1) return "multi";
		if (ranges.length === 1) return { start: sec(ranges[0][1], ranges[0][2]), end: sec(ranges[0][3], ranges[0][4]) };
		const s = text.match(new RegExp(c.start_pattern, "i")), e = text.match(new RegExp(c.end_pattern, "i"));
		// a start in seconds alone («start at 42 seconds», «start at :58») — start_seconds_pattern
		const ss = !s && c.start_seconds_pattern ? text.match(new RegExp(c.start_seconds_pattern, "i")) : null;
		// «(up to 1:38)», «until 3:16» — up_to; env VIDTIMEUPTO_OFF
		const ut = c.up_to;
		const u = !e && ut && ut.enabled !== false && ut.pattern
			&& !(typeof process !== "undefined" && process.env && process.env[ut.env ?? "VIDTIMEUPTO_OFF"])
			? text.match(new RegExp(ut.pattern, "i")) : null;
		let start = s ? sec(s[1], s[2]) : (ss ? Number(ss[1] ?? ss[2]) : null);
		let end = e ? sec(e[1], e[2]) : (u ? sec(u[1], u[2]) : null);
		// the writers' other spellings — «Start; 1.36», «Finish; 6.38», «thru to 4:09», «play till 1.55», «0.37 approx. - 1.10» —
		// read only where the patterns above left the start or the end unread (dialects; env VIDTIMEDIALECT_OFF)
		const dl = c.dialects;
		if (dl && dl.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[dl.env ?? "VIDTIMEDIALECT_OFF"])) {
			if (start === null && end === null && dl.range_pattern) {
				const r = [...text.matchAll(new RegExp(dl.range_pattern, "gi"))];
				if (r.length > 1) return "multi";
				if (r.length === 1) return { start: sec(r[0][1], r[0][2]), end: sec(r[0][3], r[0][4]) };
			}
			const fr = dl.from;   // «[From 3:28]» (dialects.from; env VIDTIMEFROM_OFF)
			if (start === null && fr && fr.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[fr.env ?? "VIDTIMEFROM_OFF"])) { const m = text.match(new RegExp(fr.pattern, "i")); if (m) start = sec(m[1], m[2]); }
			if (start === null && dl.start_pattern) { const m = text.match(new RegExp(dl.start_pattern, "i")); if (m) start = sec(m[1], m[2]); }
			if (end === null && dl.end_pattern) { const m = text.match(new RegExp(dl.end_pattern, "i")); if (m) end = sec(m[1], m[2]); }
		}
		return start === null && end === null ? null : { start, end };
	}

	/** A crop as the embed address's query («?start=10&amp;end=132»; start omitted at 0), or "" for none / an end before
	 *  the start / two ranges. */
	static #cropQuery(got) {
		if (got === null || got === "multi" || !got) return "";
		const { start, end } = got;
		if (start !== null && end !== null && end <= start) return "";
		const p = [];
		if (start) p.push(`start=${start}`);
		if (end !== null) p.push(`end=${end}`);
		return p.length ? `?${p.join("&amp;")}` : "";
	}

	/**
	 * THE CROP OF A VIDEO BUILT INSIDE A WIDGET. A carousel slide's, a tab's or an accordion panel's YouTube embed is built
	 * by its widget builder from the video id alone, so the crop the writer typed beside the video («[Video starting at
	 * 0:07, to 0:22] <address>», a Media List row's «<address> (Please start video at 1:00)») never reached it. This page
	 * post-pass gives a YouTube embed with no query whose id the media builder never handled the ONE crop written beside
	 * that id in the Writers Template — the paragraph that holds it, or the table cell (else the row) — or in its Media
	 * List row; two different crops give none. Data elements.video_time_range.widget_postpass; env VIDTIMEWIDGET_OFF.
	 * @param {string} bodyHtml - the page body
	 * @param {ConversionRun} run - the run (wtBlocks, mediaItems, the ids the media builder handled)
	 * @returns {string} the body
	 */
	/**
	 * THE ADDRESS TYPED IN BRACKETS AFTER ITS NAME. «Accessible Chef (https://accessiblechef.com/recipes/)»: the closing bracket went into the
	 * address, so the link opened nothing, and the opening one stayed on the button. Data elements.link_bracket; env LINKBRACKET_OFF.
	 */
	static linkBracketPostpass(bodyHtml) {
		const c = DataService.Data.EmitTemplates.elements?.link_bracket;
		if (!c || c.enabled === false || !bodyHtml || (typeof process !== "undefined" && process.env && process.env[c.env ?? "LINKBRACKET_OFF"])) return bodyHtml;
		return bodyHtml.replace(/<a href="(https?:[^"()]*)\)"([^>]*)>([\s\S]*?)<\/a>/g, (w, u, rest, inner) => `<a href="${u}"${rest}>${inner.replace(/\s*\((?=\s*(?:<\/|$))/, "")}</a>`);
	}

	static videoTimePostpass(bodyHtml, run) {
		const c = DataService.Data.EmitTemplates.elements?.video_time_range;
		const w = c?.widget_postpass;
		if (!c || c.enabled === false || !w || w.enabled === false) return bodyHtml;
		if (typeof process !== "undefined" && process.env && (process.env[c.env ?? "VIDTIME_OFF"] || process.env[w.env ?? "VIDTIMEWIDGET_OFF"])) return bodyHtml;
		if (!bodyHtml || bodyHtml.indexOf("/embed/") < 0) return bodyHtml;
		const done = run?._timeParamsIds ?? new Set();
		const cache = new Map(), nth = new Map();
		// A VIDEO TYPED IN SEVERAL PLACES: each player takes the times typed at its own place, none where the writer typed none
		// (widget_postpass.each_place; env VIDTIMEEACH_OFF)
		const ep = w.each_place, epOn = !!ep && ep.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[ep.env ?? "VIDTIMEEACH_OFF"]);
		const own = (id) => {
			const places = this.#cropPlaces(id, run, c);
			const players = (bodyHtml.match(new RegExp(`/embed/${id}[?"]`, "g")) ?? []).length;
			return places.length > 1 && places.length === players && new Set(places).size > 1 ? places : null;
		};
		return bodyHtml.replace(/(youtube(?:-nocookie)?\.com\/embed\/)([\w-]{11})(?=")/g, (whole, host, id) => {
			if (done.has(id)) return whole;
			if (epOn) {
				if (!nth.has(id)) nth.set(id, { places: bodyHtml.includes(`/embed/${id}?`) ? null : own(id), at: 0 });
				const n = nth.get(id);
				if (n.places) return whole + n.places[n.at++];
			}
			if (!cache.has(id)) cache.set(id, this.#cropFor(id, run, c));
			return whole + cache.get(id);
		});
	}

	/**
	 * A STOCK PICTURE IS NEVER A WEBSITE BUTTON. Through several authoring forms («[image] <address>» after a modal, an
	 * activity table's picture cell, a tile's picture, «Image: iStock: stepping stone: <address>») an iStock picture's
	 * address reached the external-destination rule and shipped as «Go to website», or as the address of the writer's own
	 * button («Yes», «Go to journal»), while the human build shows the picture. This page post-pass renders such an
	 * address as the picture placeholder (the image path's own form): a button carrying a default label is replaced by the
	 * picture; a writer's labelled button keeps its label with an empty link, and the picture follows it.
	 * Data image.stock_button {host_pattern, default_labels}; env STOCKBUTTON_OFF.
	 * @param {string} bodyHtml - the page body
	 * @param {ConversionRun} run - the run (image mode, iStock titles)
	 * @returns {string} the body
	 */
	static stockButtonPostpass(bodyHtml, run) {
		const tpl = DataService.Data.EmitTemplates.image;
		const c = tpl?.stock_button;
		if (!c || c.enabled === false) return bodyHtml;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "STOCKBUTTON_OFF"]) return bodyHtml;
		if (!bodyHtml || bodyHtml.indexOf("externalButton") < 0) return bodyHtml;
		const host = new RegExp(c.host_pattern ?? "^https?:\\/\\/(?:www\\.)?istockphoto\\.com\\/", "i");
		const defaults = new Set((c.default_labels ?? ["Go to website"]).map((l) => Utils.Fold(l)));
		return bodyHtml.replace(/<a href="([^"]*)" target="_blank"><div class="externalButton">([^<]*)<\/div><\/a>/g, (whole, href, label) => {
			const url = Utils.DecodeHtml ? Utils.DecodeHtml(href) : href.replace(/&amp;/g, "&");
			if (!host.test(url)) return whole;
			const id = this.CanonicalStockUrl(url).match(/gm-?(\d{6,10})/)?.[1] ?? null;
			if (!id) return whole;
			const pic = run?.imageMode === "P"
				? [this.FinishImg(Utils.FillTemplate(tpl.mode_P.visible, { label: `iStock-${id}` }), url, id, run),
					this.FinishImg(Utils.FillTemplate(tpl.mode_P.comment, { filename: Utils.FillTemplate(tpl.filename_rules.istock, { id }) }), url, id, run)].join("\n")
				: this.FinishImg(Utils.FillTemplate(tpl.mode_D.visible, { filename: Utils.FillTemplate(tpl.filename_rules.istock, { id }) }), url, id, run);
			if (defaults.has(Utils.Fold(label))) return pic;
			return `<a href="" target="_blank"><div class="externalButton">${label}</div></a>\n${pic}`;
		});
	}

	/**
	 * A PRODUCTION DOCUMENT IS THE DEVELOPER'S NOTE, NOT A LEARNER LINK. The writer links the documents the production team
	 * works from — the audiovisual request («Audiovisual Request Template FUN06 Pronunciation.docx»), the audio or animation
	 * script, the Creative Services audio list — on the school's SharePoint / Drive; a paragraph that is only such a link
	 * showed the learner a link to a sign-in page. This page post-pass turns that paragraph (or list item) into the
	 * Designer/Developer To Do naming the document and its address (removed outright when the red note just before it already
	 * names that address); hand-off boxes, notes and links inside a sentence are
	 * left as they are. Data elements.production_doc_link {word_pattern, host_pattern, note}; env PRODDOCLINK_OFF.
	 * @param {string} bodyHtml - the page body
	 * @param {ConversionRun} run - the run
	 * @returns {string} the body
	 */
	static productionDocPostpass(bodyHtml, run) {
		return this.#uploadLabelEchoPass(this.#pictureFileNamePass(this.#productionDocPass(bodyHtml, run), run));
	}

	/**
	 * THE UPLOAD BUTTON'S LABEL IS NOT SHOWN AGAIN. The writer's «[dropbox button] [engagement trigger] Upload to dropbox.» builds
	 * the upload button, and the tag's own words were printed again as a paragraph after it. A paragraph whose whole text is the
	 * upload label (label_pattern), separated from a built upload button by nothing but notes and box boundaries, is removed.
	 * Data elements.upload_label_echo {label_pattern}; env UPLOADECHO_OFF.
	 * @param {string} bodyHtml - the page body
	 * @returns {string} the body
	 */
	static #uploadLabelEchoPass(bodyHtml) {
		const c = DataService.Data.EmitTemplates.elements?.upload_label_echo;
		if (!c || c.enabled === false || !c.label_pattern) return bodyHtml;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "UPLOADECHO_OFF"]) return bodyHtml;
		// the echo in other words («Go to dropbox», «Upload to the dropbox»), past the mark a built set leaves (upload_label_echo.other_words; env DBOXECHO_OFF)
		const ow = c.other_words, owOn = ow && ow.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[ow.env ?? "DBOXECHO_OFF"]);
		const labelRe = new RegExp(`^${owOn ? ow.pattern : c.label_pattern}\\.?$`, "i");
		const src = String(bodyHtml ?? "");
		const btnRe = new RegExp(`<div class="button">${c.label_pattern}<\\/div><\\/a>`, "gi");
		const cut = [];   // [start, end) spans to remove
		let m;
		while ((m = btnRe.exec(src))) {
			let i = m.index + m[0].length;
			// step over whitespace, the button's notes and box closings
			for (;;) {
				const ws = src.slice(i).match(/^\s+/);
				if (ws) i += ws[0].length;
				if (src.startsWith("</div>", i)) { i += 6; continue; }
				if (owOn && src.startsWith("<!--cv2-left-", i)) { i = src.indexOf("-->", i) + 3; continue; }
				if (src.startsWith("<p class=\"cv2-note\"", i)) { const e = src.indexOf("</p>", i); if (e < 0) break; i = e + 4; continue; }
				break;
			}
			// the echo alone in a row of its own goes with its row; an echo right there goes alone
			const row = src.slice(i).match(/^<div class="row">\s*<div class="col-[^"]*">\s*<p>([^<]{1,40})<\/p>\s*<\/div>\s*<\/div>/);
			if (row && labelRe.test(row[1].trim())) { cut.push([i, i + row[0].length]); continue; }
			const p = src.slice(i).match(/^<p>([^<]{1,40})<\/p>/);
			if (p && labelRe.test(p[1].trim())) { cut.push([i, i + p[0].length]); continue; }
			// the echo opening the next row, which goes on with the page's own text: just the echo goes (row_lead; env UPLOADECHOROW_OFF)
			const rl = c.row_lead;
			if (rl && rl.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[rl.env ?? "UPLOADECHOROW_OFF"])) {
				const lead = src.slice(i).match(/^<div class="row">\s*<div class="col-[^"]*">\s*/);
				const q = lead ? src.slice(i + lead[0].length).match(/^<p>([^<]{1,40})<\/p>/) : null;
				if (q && labelRe.test(q[1].trim())) cut.push([i + lead[0].length, i + lead[0].length + q[0].length]);
			}
		}
		if (!cut.length) return bodyHtml;
		let out = "", at = 0;
		for (const [s, e] of cut) { if (s < at) continue; out += src.slice(at, s); at = e; }
		return out + src.slice(at);
	}

	/**
	 * A PICTURE'S FILE NAME THE WRITER LINKED IS THE DEVELOPER'S NOTE, NOT LEARNER TEXT. The writer types «[image]» with the
	 * picture's file name as the link label («__Tukutuku.jpg__» linked to the school's SharePoint copy); the picture element
	 * builds its placeholder from the address and the label was left as a learner paragraph, its address lost. This page
	 * post-pass turns a paragraph (or list item) whose whole text is such a label — a Writers Template link label that names a
	 * picture file (name_pattern) — into the Designer/Developer To Do naming the file and its address; a file name the writer
	 * typed as plain text (a lesson about naming files) is not a link label and stays. Hand-off boxes are left as they are.
	 * Data elements.picture_filename_note {name_pattern, max_words, note}; env PICFILENOTE_OFF.
	 * @param {string} bodyHtml - the page body
	 * @param {ConversionRun} run - the run (wtBlocks)
	 * @returns {string} the body
	 */
	static #pictureFileNamePass(bodyHtml, run) {
		const c = DataService.Data.EmitTemplates.elements?.picture_filename_note;
		if (!c || c.enabled === false || !c.name_pattern || !c.note) return bodyHtml;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "PICFILENOTE_OFF"]) return bodyHtml;
		const nameRe = new RegExp(c.name_pattern, "i");
		const fold = (t) => String(t ?? "").replace(/[*_]/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim().toLowerCase();
		const labels = new Map();
		for (const b of (run?.wtBlocks ?? [])) for (const l of (b?.links ?? [])) {
			const t = fold(l?.text);
			if (t && nameRe.test(t) && l?.target && t.split(" ").length <= (c.max_words ?? 12) && !labels.has(t)) labels.set(t, String(l.target));
		}
		if (!labels.size) return bodyHtml;
		const todo = DataService.Data.EmitTemplates.red_flag?.todo_form
			?? "<p class=\"cv2-note\" style=\"color: red; font-weight: bold;\">Designer/Developer To Do: {text}</p>";
		const one = (seg) => seg.replace(/<(p|li)>\s*(?:<(b|i|strong|em)>\s*)?([^<>]{2,200}?)(?:\s*<\/\2>)?\s*<\/\1>/g, (whole, el, _w, words) => {
			const url = labels.get(fold(words));
			if (!url) return whole;
			const note = Utils.FillTemplate(todo, { text: Utils.FillTemplate(c.note, { label: words.trim(), url }) });
			return el === "li" ? `<li>${note}</li>` : note;
		});
		const src = String(bodyHtml ?? "");
		let out = "", i = 0;
		const open = /<div class="cv2-interactive/g;
		let m;
		while ((m = open.exec(src))) {
			if (m.index < i) continue;
			out += one(src.slice(i, m.index));
			const r = /<div\b|<\/div>/g;
			r.lastIndex = m.index;
			let depth = 0, mm, end = src.length;
			while ((mm = r.exec(src))) { depth += mm[0] === "</div>" ? -1 : 1; if (depth === 0) { end = r.lastIndex; break; } }
			out += src.slice(m.index, end);
			i = end; open.lastIndex = end;
		}
		return out + one(src.slice(i));
	}

	/**
	 * A LINK ONLY STAFF CAN OPEN IS THE DEVELOPER'S NOTE. The writer's working copies (SharePoint, Outlook, Google Drive / Docs) send a
	 * learner to a sign-in page: a button keeps its label with an empty address, linked words become plain words, a line that is only
	 * a file's name or the address goes, and the address stands in a Designer To Do beside it. Hand-off boxes and notes are left.
	 * Data elements.staff_link; env STAFFLINK_OFF.
	 * @param {string} bodyHtml - the finished page body
	 * @param {ConversionRun} run - the run
	 * @returns {string} the body
	 */
	static staffLinkPostpass(bodyHtml, run) {
		const c = DataService.Data.EmitTemplates.elements?.staff_link, src = String(bodyHtml ?? "");
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env])) return bodyHtml;
		const host = new RegExp(c.host_pattern, "i"), open = new RegExp(c.open_pattern, "i"), file = new RegExp(c.file_name_pattern, "i"), addr = new RegExp(c.address_pattern, "i");
		const staff = (h) => { const u = h.replace(/&amp;/g, "&"); return host.test(u) && !open.test(u); };
		const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
		const form = DataService.Data.EmitTemplates.red_flag?.todo_form ?? "<p class=\"cv2-note\" style=\"color: red; font-weight: bold;\">Designer To Do: {text}</p>";
		const note = (kind, label, url) => Utils.FillTemplate(form, { text: Utils.FillTemplate(c[`note_${kind}`], { label, url }) });
		const A = /<a\b([^>]*?)\bhref="(https?:[^"]+)"([^>]*)>((?:(?!<a\b|<\/a>)[\s\S])*)<\/a>/g;
		const one = (seg) => {
			// a button: its label stays, its address goes to the note after it
			// the same file twice in a row, the second button labelled with the bare file name: one button
			let s = seg.replace(/(<a\b[^>]*\bhref="(https?:[^"]+)"[^>]*>\s*<div\b[^>]*class="[^"]*button[^"]*"[^>]*>[^<]*<\/div>\s*<\/a>)\s*<a\b[^>]*\bhref="\2"[^>]*>\s*<div\b[^>]*class="[^"]*button[^"]*"[^>]*>([^<]*)<\/div>\s*<\/a>/g,
				(whole, first, href, label) => (staff(href) && file.test(label) ? first : whole));
			s = s.replace(A, (whole, pre, href, post, inner, off, str) => {
				if (!staff(href) || !/^\s*<div\b[^>]*class="[^"]*button/i.test(inner)) return whole;
				const bare = `<a${pre}href=""${post}>${inner}</a>`, next = str.slice(off + whole.length, off + whole.length + 1500);
				const said = /^(?:\s|<\/div>|<a\b[^>]*>(?:(?!<\/a>)[\s\S])*<\/a>|<p class="cv2-note"[^>]*>(?:(?!<\/p>)[\s\S])*<\/p>)*/.exec(next)[0].includes(href);
				return said ? bare : `${bare}\n${note("button", text(inner), href)}`;
			});
			// words: the innermost line that holds them keeps the words and is followed by the note
			s = s.replace(/<(p|li|td|th|h[1-6])\b([^>]*)>((?:(?!<(?:p|li|td|th|h[1-6]|div|ul|ol|table)\b|<\/\1>)[\s\S])*)<\/\1>/g, (whole, el, attrs, inner) => {
				if (/cv2-note/.test(attrs)) return whole;
				const notes = []; let alone = null;
				const kept = inner.replace(A, (w, pre, href, post, label) => {
					if (!staff(href)) return w;
					const t = text(label), raw = addr.test(t), only = text(inner) === t;
					if (!t) return w;
					const gone = raw || (only && file.test(t)); if (gone && only) alone = true;
					notes.push(note(gone ? "file" : "words", raw ? "linked document" : t, href));
					return gone ? "" : label;
				});
				if (!notes.length) return whole;
				const N = [...new Set(notes)].join("\n"), left = kept.replace(/\(\s*\)/g, "");
				if (alone || !text(left)) return el === "p" || /^h/.test(el) ? N : `<${el}${attrs}>${N}</${el}>`;
				return el === "p" || /^h/.test(el) ? `<${el}${attrs}>${left.trimEnd()}</${el}>\n${N}` : `<${el}${attrs}>${left.trimEnd()}\n${N}</${el}>`;
			});
			return s;
		};
		let out = "", i = 0, m; const box = /<div class="cv2-interactive/g;
		while ((m = box.exec(src))) {
			if (m.index < i) continue;
			out += one(src.slice(i, m.index));
			const r = /<div\b|<\/div>/g; r.lastIndex = m.index;
			let depth = 0, mm, end = src.length;
			while ((mm = r.exec(src))) { depth += mm[0] === "</div>" ? -1 : 1; if (depth === 0) { end = r.lastIndex; break; } }
			out += src.slice(m.index, end); i = end; box.lastIndex = end;
		}
		return out + one(src.slice(i));
	}

	/** The production-document pass (see productionDocPostpass). */
	static #productionDocPass(bodyHtml, run) {
		const c = DataService.Data.EmitTemplates.elements?.production_doc_link;
		if (!c || c.enabled === false || !c.word_pattern || !c.host_pattern || !c.note) return bodyHtml;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "PRODDOCLINK_OFF"]) return bodyHtml;
		const src = String(bodyHtml ?? "");
		if (src.indexOf("<a href=") < 0) return bodyHtml;
		const wordRe = new RegExp(c.word_pattern, "i"), hostRe = new RegExp(c.host_pattern, "i");
		const todo = DataService.Data.EmitTemplates.red_flag?.todo_form
			?? "<p class=\"cv2-note\" style=\"color: red; font-weight: bold;\">Designer/Developer To Do: {text}</p>";
		const one = (seg) => seg.replace(/<(p|li)>\s*(?:<(b|i|strong|em)>\s*)?<a href="([^"]+)"[^>]*>([^<]{2,200})<\/a>(?:\s*<\/\2>)?\s*<\/\1>/g,
			(whole, el, _w, href, words, off, str) => {
				const url = href.replace(/&amp;/g, "&");
				if (!hostRe.test(url) || !wordRe.test(words)) return whole;
				// the red note just before it already names the address (the audiovisual item's own To Do): nothing to add
				const prev = str.slice(Math.max(0, off - 1200), off);
				const lastNote = prev.lastIndexOf('class="cv2-note"');
				const noteEnd = lastNote >= 0 ? prev.indexOf("</p>", lastNote) : -1;
				if (noteEnd >= 0 && !/<(?:p|li|h\d|div|img|audio|iframe)\b/.test(prev.slice(noteEnd + 4))
					&& prev.slice(lastNote, noteEnd).includes(href)) return "";
				const note = Utils.FillTemplate(todo, { text: Utils.FillTemplate(c.note, { label: words.trim(), url: href }) });
				return el === "li" ? `<li>${note}</li>` : note;
			});
		// the hand-off boxes (the developer's raw copy of the writer's lines) are copied through untouched
		let out = "", i = 0;
		const open = /<div class="cv2-interactive/g;
		let m;
		while ((m = open.exec(src))) {
			if (m.index < i) continue;
			out += one(src.slice(i, m.index));
			const r = /<div\b|<\/div>/g;
			r.lastIndex = m.index;
			let depth = 0, mm, end = src.length;
			while ((mm = r.exec(src))) { depth += mm[0] === "</div>" ? -1 : 1; if (depth === 0) { end = r.lastIndex; break; } }
			out += src.slice(m.index, end);
			i = end; open.lastIndex = end;
		}
		return out + one(src.slice(i));
	}

	/** The query typed at each place the Writers Template types a video's address, in order («» where none is typed). */
	static #cropPlaces(id, run, c) {
		// «0- 1.01» — a clip from the very beginning, its start typed as a bare nought (each_place.zero_start_pattern)
		const zp = c.widget_postpass?.each_place?.zero_start_pattern;
		const add = (s) => {
			let r = this.#readCrop(s, c);
			const z = !r && zp ? String(s ?? "").match(new RegExp(zp, "i")) : null;
			if (z) r = { start: null, end: Number(z[1]) * 60 + Number(z[2]) };
			out.push(r === "multi" ? "" : this.#cropQuery(r));
		};
		const out = [];
		for (const b of (run?.wtBlocks ?? [])) {
			const cells = b?.kind === "para" ? [b.text] : b?.kind === "table" && Array.isArray(b.rows) ? b.rows.flat() : [];
			for (const x of cells) if (String(x ?? "").includes(id)) add(x);
		}
		return out;
	}

	/** The one crop written beside a video id in the run's Writers Template blocks and Media List rows, as a query. */
	static #cropFor(id, run, c) {
		const seen = new Map();
		const add = (words) => {
			const r = this.#readCrop(words, c);
			if (r === "multi") seen.set("multi", r);
			else if (r) seen.set(JSON.stringify(r), r);
		};
		const has = (s) => String(s ?? "").includes(id);
		// A ROW OF TWO OR MORE LINKED VIDEOS CROPS EACH IN ITS OWN CELL: «__How to play with your dog__ ║ … ║ __Roni Sagi
		// and rhythm inspire__ [Dev team cut at 2:15]» — the crop typed beside one video is that video's, not the row's. A
		// cell belongs to the longest of the row's link words it holds. Data video_time_range.widget_postpass.link_cell;
		// env VIDTIMELINKCELL_OFF.
		const lc = c.widget_postpass?.link_cell;
		const lcOn = !!lc && lc.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[lc.env ?? "VIDTIMELINKCELL_OFF"]);
		const lw = (s) => String(s ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/[*_]/g, "")
			.replace(/\s+/g, " ").trim().toLowerCase();
		const idOf = (t) => String(t ?? "").match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/))([\w-]{11})/)?.[1] ?? null;
		const ownCells = (cells, links) => {
			const vids = new Set(links.map((l) => idOf(l?.target)).filter(Boolean));
			if (vids.size < 2) return null;
			const named = links.filter((l) => lw(l?.text).length >= (lc.min_text_chars ?? 3));
			const out = (cells ?? []).filter((x) => {
				const cw = lw(x);
				const own = named.filter((l) => cw.includes(lw(l.text))).sort((a, z) => lw(z.text).length - lw(a.text).length)[0];
				return own && has(own.target);
			});
			return out.length ? out : null;
		};
		for (const b of (run?.wtBlocks ?? [])) {
			if (b?.kind === "para") {
				if (has(b.text) || (b.links ?? []).some((l) => has(l?.target))) add(b.text);
			} else if (b?.kind === "table" && Array.isArray(b.rows)) {
				b.rows.forEach((cells, r) => {
					const inCells = (cells ?? []).filter((x) => has(x));
					const rl = b.rowLinks?.[r] ?? [];
					if (inCells.length) inCells.forEach(add);
					else if (rl.some((l) => has(l?.target))) {
						const own = lcOn ? ownCells(cells, rl) : null;
						if (own) own.forEach(add);
						else add((cells ?? []).join(" ║ "));
					}
				});
			}
		}
		for (const m of (run?.mediaItems ?? [])) if (has(m?.url) || has(m?.rowText)) add(m.rowText);
		if (seen.size !== 1 || seen.has("multi")) return "";
		return this.#cropQuery([...seen.values()][0]);
	}

	/**
	 * The missing-source flag of an address-less media tag. When the tag's line is the writer's brackets only and they
	 * carry words beyond the bare kind («[Insert video – 1. section one teaching]», «[Insert Video Item 4]», «[Video]
	 * [Audiovisual item 11]»), the flag names those brackets, verbatim, in place of «[video]» — the developer's only
	 * record of WHICH video goes there. A line with words outside its brackets keeps the bare flag (media_free_note ships
	 * those words as the Writers Note). Data elements.no_url_writer_tag; env NOURLTAG_OFF.
	 * @param {object} it - the media tag's body item
	 * @param {string} kind - "video" / "embed" / …
	 * @param {ConversionRun} run - the current conversion run
	 * @returns {string} the red flag's HTML
	 */
	/**
	 * The Media List row a NUMBERED media tag with no address of its own points at («[Item 1] [Video] Youtube Matike
	 * Maranga (Karaoke)»): the row with the tag's number where the list numbers its rows; else, among the rows of the
	 * tag's kind that carry an address, the one sharing the most of the tag's title words (kind words removed) with the
	 * row's visible words, weighted up when the row's page is the tag's block's own page (the acknowledgements' page-record
	 * evidence, counted only when the run trusts the page records) — a unique best with a positive score; a title-less tag
	 * takes only a unique same-page row. Data elements.media_list_item_row; env MLITEMROW_OFF. The bilingual cell's video
	 * part (BilingualBuilder) resolves through the same reading.
	 * @param {Object} it - the media tag's body item (text, blackAfter, block.wtPage)
	 * @param {string} kind - "video" / "audio" / "embed"
	 * @param {ConversionRun} run - the run (its mediaItems, pageRecordsUsable)
	 * @returns {string|undefined} the row's address, or undefined when the rule does not decide
	 */
	static MediaListRowUrl(it, kind, run) {
		const c = DataService.Data.EmitTemplates.elements?.media_list_item_row;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env ?? "MLITEMROW_OFF"])) return undefined;
		if (!(c.kinds ?? ["video"]).includes(kind) || !Array.isArray(run?.mediaItems) || !run.mediaItems.length) return undefined;
		const RED = /\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu;
		const own = `${String(it?.text ?? "")} ${String(it?.blackAfter ?? "")}`.replace(RED, " ");
		const ref = own.match(new RegExp(c.item_pattern ?? "\\[\\s*(?:insert\\s+)?(?:media\\s+)?item\\s*(\\d*)\\s*\\]", "i"));
		// a tag with no «[Item N]» names its row by title alone (title_only; env MLTITLEROW_OFF) — the words reading below, held to
		// its own floors (min_words title words, a unique best sharing min_score of them)
		const to = c.title_only;
		const titleOnly = !ref && !!to && to.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[to.env ?? "MLTITLEROW_OFF"]);
		if (!ref && !titleOnly) return undefined;
		const n = ref ? parseInt(ref[1], 10) : NaN;
		const num = (s) => parseInt(String(s ?? "").replace(/\D/g, ""), 10);
		const items = run.mediaItems;
		// a mail-safety wrapper around the address («…safelinks.protection.outlook.com/?url=https%3A%2F%2Fwww.youtube…»)
		// is unwrapped (unwrap_pattern: its first group is the encoded address)
		const unwrapRe = c.unwrap_pattern ? new RegExp(c.unwrap_pattern, "i") : null;
		const addr = (m) => {
			const u = String(m?.url ?? "").trim();
			const w = unwrapRe ? u.match(unwrapRe) : null;
			if (!w) return u;
			try { return decodeURIComponent(w[1]); } catch { return u; }
		};
		// a row embeds once: the rows this reading has already given to an earlier tag of the run — the same writer's
		// line asked again (a bilingual row's second language cell) is the same tag, not an earlier one
		const used = (run._mlRowsUsed ??= new Map());
		const key = own.replace(/\s+/g, " ").trim().toLowerCase();
		const take = (m) => { if (!used.has(m)) used.set(m, key); return addr(m); };
		// (1) the writer's number, where the list numbers its rows (a number that finds no addressed row falls to the words)
		if (Number.isInteger(n) && items.some((m) => Number.isInteger(num(m.itemNo)))) {
			const hit = items.find((m) => num(m.itemNo) === n);
			if (hit && addr(hit)) return take(hit);
		}
		// (2) the row of the tag's kind whose visible words hold the tag's title words
		const fold = (s) => String(s ?? "").replace(RED, " ").replace(/\[LINK:[^\]]*\]/g, " ").replace(/https?:\/\/\S+/g, " ")
			.replace(/[*_]/g, "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
		const kindWords = new Set(c.kind_words ?? []);
		const minLen = c.min_word_chars ?? 2;
		// the numbered form's title sits outside its brackets («[Item 1] [Video] Youtube Matike Maranga»); the title-only form's
		// inside them («[Interactive: Video: Sustainable Development Goals]») — the brackets themselves are the only mark removed
		const titleSrc = titleOnly ? own.replace(/[[\]]/g, " ") : own.replace(/\[[^[\]]*\]/g, " ");
		const title = new Set(fold(titleSrc).split(" ").filter((w) => w.length >= minLen && !kindWords.has(w)));
		const typeRe = new RegExp(c.row_type_pattern ?? "video", "i");
		const page = run.pageRecordsUsable && Number.isInteger(it?.block?.wtPage) ? it.block.wtPage : null;
		const weight = c.same_page_weight ?? 10;
		const penalty = c.used_penalty ?? 5;
		const scored = [];
		for (const m of items) {
			if (!typeRe.test(String(m?.itemType ?? "")) || !addr(m)) continue;
			const rw = new Set(fold(m.rowText ?? `${m.description ?? ""} ${m.source ?? ""}`).split(" "));
			let s = [...title].filter((w) => rw.has(w)).length;
			if (page !== null && m.wtPage === page) s += weight;
			if (used.has(m) && used.get(m) !== key) s -= penalty;   // a row an earlier tag took is this tag's only when nothing else names it
			if (s > 0) scored.push({ m, s });
		}
		if (!title.size && !(page !== null)) return undefined;
		if (titleOnly && title.size < (to.min_words ?? 2)) return undefined;
		scored.sort((a, b) => b.s - a.s);
		if (!scored.length || (scored.length > 1 && scored[0].s === scored[1].s)) return undefined;
		if (!title.size && scored[0].s < weight) return undefined;
		// the title-only form: the shared words alone must reach min_score (the same-page weight is not a word)
		if (titleOnly && (scored[0].s - (page !== null && scored[0].m.wtPage === page ? weight : 0)) < (to.min_score ?? 2)) return undefined;
		return take(scored[0].m);
	}

	/**
	 * The video address of the Media List row a kind-less reference names by number («[Insert media item 27]», row 27 a
	 * video): only where one row of the list carries that number, its type is a video and its address is one the page embeds.
	 * Data elements.media_item_video.list_row; env MLNUMVIDEO_OFF.
	 * @returns {string} the address, or "" (the image path)
	 */
	static MediaListVideoByNumber(it, run, hostRe) {
		const c = DataService.Data.EmitTemplates.elements?.media_item_video?.list_row;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env])) return "";
		const own = `${it?.text ?? ""} ${it?.blackAfter ?? ""}`;
		const n = own.match(new RegExp(c.number_pattern, "i"))?.[1];
		if (!n || new RegExp(c.deny_pattern, "i").test(own)) return "";
		const rows = (run?.mediaItems ?? []).filter((m) => parseInt(String(m.itemNo ?? "").replace(/\D/g, ""), 10) === +n);
		if (rows.length !== 1 || !new RegExp(c.row_type_pattern, "i").test(String(rows[0].itemType ?? ""))) return "";
		const url = String(rows[0].url ?? "").trim();
		return hostRe.test(url) ? url : "";
	}

	/**
	 * The stock picture of the Media List row a picture request names by number, where the request carries no address: one row with
	 * that number, its type no video or sound, its source a stock picture's address or «Stock photo ID:1217050720».
	 * Data image.list_row; env MLNUMPICTURE_OFF.
	 * @returns {string} the picture's stock address (the row's description as its words), or ""
	 */
	static MediaListPictureByNumber(it, run) {
		const c = DataService.Data.EmitTemplates.image?.list_row;
		if (!c || c.enabled === false || (typeof process !== "undefined" && process.env && process.env[c.env])) return "";
		const own = `${it?.text ?? ""}`, n = own.match(new RegExp(c.number_pattern, "i"))?.[1];
		if (!n || new RegExp(c.deny_pattern, "i").test(own)) return "";
		const rows = (run?.mediaItems ?? []).filter((m) => parseInt(String(m.itemNo ?? "").replace(/\D/g, ""), 10) === +n);
		if (rows.length !== 1 || new RegExp(c.row_type_deny, "i").test(String(rows[0].itemType ?? ""))) return "";
		const u = String(rows[0].url ?? ""), id = u.match(new RegExp(c.id_pattern, "i"))?.[1];
		if (/^https?:/i.test(u)) return /istockphoto/i.test(u) && /gm-?\d{6,10}/.test(u) ? this.CanonicalStockUrl(u) : "";
		return id ? `https://www.istockphoto.com/photo/${Utils.Slugify(String(rows[0].description ?? "")) || "picture"}-gm${id}` : "";
	}

	/**
	 * A BARE VIDEO TAG AND THE MEDIA LIST'S ORDER. «[interactive: video]» with no address and no title: the list's video rows stand
	 * in page order, so the bare tags are matched to them in order, each pair sharing words (the thumbnail's own title, the lines
	 * around the tag) that are rare in the list; a tag whose words meet no row is left to the flag. Data
	 * elements.media_list_item_row.context_row; env VIDLISTORDER_OFF.
	 * @returns {{url: ?string, title: string}|null} the tag's row address (null = none matched) and the thumbnail's title
	 */
	static #contextRow(it, kind, run) {
		const all = DataService.Data.EmitTemplates.elements?.media_list_item_row, c = all?.context_row;
		if (!c || c.enabled === false || kind !== "video" || (typeof process !== "undefined" && process.env && process.env[c.env])) return null;
		if (!it?.block || !Array.isArray(run?.mediaItems)) return null;
		if (!run._videoTagRows) {
			const map = run._videoTagRows = new Map(), blocks = run.wtBlocks ?? [];
			const plain = (b) => String(b?.text ?? "").replace(/\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu, " ").replace(/\s+/g, " ").trim();
			const addrRe = /https?:|www\.|youtu/i, tagRe = new RegExp(c.tag_pattern, "i"), stop = new RegExp(c.stop_words, "i");
			const stems = (t) => new Set(Utils.Fold(String(t)).replace(/https?:\S+/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").split(" ").filter((w) => w.length >= c.min_word_chars && !stop.test(w)).map((w) => w.slice(0, c.stem_chars)));
			const id = (u) => String(u ?? "").match(/(?:v=|youtu\.be\/|embed\/|vimeo\.com\/)([\w-]+)/)?.[1] ?? "";
			const used = blocks.map((b) => (b.kind === "table" ? JSON.stringify(b.rows ?? "") : String(b.text ?? "")) + (b.links ?? []).map((l) => l.target).join(" ")).join(" ");
			const rows = run.mediaItems.filter((m) => new RegExp(all.row_type_pattern ?? "video", "i").test(String(m.itemType ?? "")) && this.MediaListRowEmbeddable(m.url) && id(m.url) && !used.includes(id(m.url)))
				.map((m) => ({ m, w: stems(`${m.rowText ?? ""} ${m.description ?? ""} ${m.source ?? ""}`) }));
			const df = new Map(); for (const r of rows) for (const w of r.w) df.set(w, (df.get(w) ?? 0) + 1);
			const tags = [];
			blocks.forEach((b, i) => {
				if (b.kind !== "para" || !tagRe.test(plain(b)) || (b.links ?? []).length || addrRe.test(plain(b))) return;
				const next = blocks[i + 1]?.kind === "para" ? blocks[i + 1] : null;
				if (next && ((next.links ?? []).length || addrRe.test(plain(next)))) return;
				const alts = [...(b.picAlts ?? []), ...(next && !tagRe.test(plain(next)) ? next.picAlts ?? [] : [])];
				const near = [plain(b).replace(/\[[^\]]*\]/g, " "), next ? plain(next) : ""];
				for (let k = i - 1, n = 0; k >= 0 && n < c.lines_before; k--) if (blocks[k].kind === "para" && plain(blocks[k])) { near.push(plain(blocks[k])); n++; }
				tags.push({ b, title: alts[0] ?? "", a: stems(alts.join(" ")), n: stems(near.join(" ")) });
			});
			const score = (t, r) => { let s = 0; for (const w of r.w) s += (t.a.has(w) ? c.title_weight : t.n.has(w) ? 1 : 0) / df.get(w); return s >= c.min_score ? s : 0; };
			// the best pairing that keeps both in order
			const T = tags.length, R = rows.length, best = Array.from({ length: T + 1 }, () => new Float64Array(R + 1));
			for (let i = T - 1; i >= 0; i--) for (let j = R - 1; j >= 0; j--) { const s = score(tags[i], rows[j]); best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], s ? s + best[i + 1][j + 1] : 0); }
			for (let i = 0, j = 0; i < T; i++) {
				while (j < R && best[i][j] === best[i][j + 1]) j++;
				const s = j < R ? score(tags[i], rows[j]) : 0;
				if (s && best[i][j] === s + best[i + 1][j + 1]) { map.set(tags[i].b, { url: String(rows[j].m.url).trim(), title: tags[i].title }); j++; }
				else map.set(tags[i].b, { url: null, title: tags[i].title });
			}
		}
		return run._videoTagRows.get(it.block) ?? null;
	}

	/** The Media List row's address when the page can embed it (embed_host_pattern); otherwise it is kept on
	 *  it._mlRowUrl for the developer's flag and undefined is returned. */
	static #mediaListRowEmbedUrl(it, kind, run) {
		let url = this.MediaListRowUrl(it, kind, run);
		if (!url && !it._mediaUrl) { const cr = this.#contextRow(it, kind, run); if (cr?.url) { it._contextRow = true; url = cr.url; } else if (cr?.title) it._thumbTitle = cr.title; }
		if (!url) return undefined;
		if (this.MediaListRowEmbeddable(url)) return url;
		it._mlRowUrl = url;
		return undefined;
	}

	/** True when a Media List row's address is on a host the page embeds (data media_list_item_row.embed_host_pattern;
	 *  no pattern = every address). */
	static MediaListRowEmbeddable(url) {
		const c = DataService.Data.EmitTemplates.elements?.media_list_item_row;
		if (!c || !c.embed_host_pattern) return true;
		return new RegExp(c.embed_host_pattern, "i").test(String(url ?? ""));
	}

	/**
	 * The developer's flag for a Media List address the page cannot embed: the writer's own line and the address, so
	 * whoever finishes the page knows which file to re-host (data media_list_item_row.not_embeddable_flag).
	 * @param {Object} it - the media tag's body item (its text names the writer's line)
	 * @param {ConversionRun} run - the run
	 * @param {string} url - the row's address
	 * @param {string} [label] - the line to name (default: the tag's own words)
	 * @param {string} [template] - the flag's wording (default: media_list_item_row.not_embeddable_flag)
	 * @returns {string} the red flag's HTML
	 */
	static MediaListRowFlag(it, run, url, label, template) {
		const c = DataService.Data.EmitTemplates.elements?.media_list_item_row ?? {};
		const RED = /\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu;
		const l = (label ?? `${String(it?.text ?? "")} ${String(it?.blackAfter ?? "")}`).replace(RED, " ").replace(/https?:\/\/\S+/g, " ")
			.replace(/\s+/g, " ").trim();
		return NotesAndComments.redFlag(Utils.FillTemplate(template ?? c.not_embeddable_flag
			?? "{label} — the Media List address is not one the page can embed; re-host the video: {url}", { label: l, url }), run);
	}

	/**
	 * The login-wall form for a widget builder's own video frame (a carousel slide): the red flag naming the slide's
	 * words and the address, then the empty frame shell — or null when the page may frame the address. The same reading
	 * as media()'s (elements.video_login_wall and its document_hosts); the caller's own switch decides whether to ask.
	 * @param {string} url - the slide's address
	 * @param {string} [label] - the slide's words
	 * @param {ConversionRun} [run] - the run
	 * @returns {string|null} the flag and the shell, or null
	 */
	static LoginWallFrame(url, label, run) {
		const hit = this.#loginWall(url);
		if (!hit) return null;
		const lw = DataService.Data.EmitTemplates.elements.video_login_wall;
		const it = { text: String(label ?? ""), blackAfter: "" };
		const r = run && typeof run.CountRedFlag === "function" ? run : { CountRedFlag() {} };   // a caller without the run still gets the flag
		return `${this.MediaListRowFlag(it, r, url, undefined, hit.flag ?? lw.flag)}\n${lw.shell ?? '<div class="videoSection ratio ratio-16x9">\n<iframe></iframe>\n</div>'}`;
	}

	/** The login-wall block a video address falls under — the block itself (a SharePoint video file, host_pattern) or its
	 *  document_hosts sub-block (the request document, its own flag wording) — or null when the page may frame the address
	 *  (data elements.video_login_wall; off, or no pattern, = never). */
	static #loginWall(url) {
		const c = DataService.Data.EmitTemplates.elements?.video_login_wall;
		if (!c || c.enabled === false || !c.host_pattern
			|| (typeof process !== "undefined" && process.env && process.env[c.env ?? "VIDLOGINWALL_OFF"])) return null;
		const u = String(url ?? "");
		if (new RegExp(c.host_pattern, "i").test(u)) return c;
		const d = c.document_hosts;
		if (d && d.enabled !== false && d.host_pattern
			&& !(typeof process !== "undefined" && process.env && process.env[d.env ?? "VIDLOGINWALLDOC_OFF"])
			&& new RegExp(d.host_pattern, "i").test(u)) return d;
		// an address that is no video player or video file is an ordinary web page: the same empty frame and a note naming
		// it (video_login_wall.web_pages; env VIDWEBPAGE_OFF)
		const w = c.web_pages;
		if (w && w.enabled !== false && w.player_pattern && /^https?:\/\//i.test(u)
			&& !(typeof process !== "undefined" && process.env && process.env[w.env ?? "VIDWEBPAGE_OFF"])
			&& !new RegExp(w.player_pattern, "i").test(u)) {
			const t = w.tiktok;
			return t && new RegExp(t.host_pattern, "i").test(u) ? t : w;
		}
		return null;
	}

	static NoUrlFlag(it, kind, run) {
		let label = `[${kind}]`;
		const c = DataService.Data.EmitTemplates.elements?.no_url_writer_tag;
		if (c && c.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[c.env ?? "NOURLTAG_OFF"])) {
			const RED = /\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu;
			const text = String(it?.text ?? "").replace(RED, " ").replace(/\s+/g, " ").trim();
			const brackets = text.match(/\[[^[\]]*\]/g) ?? [];
			if (brackets.length && !/[\p{L}\p{N}]/u.test(text.replace(/\[[^[\]]*\]/g, " "))) {
				const kindWords = new Set(c.kind_words ?? ["insert", "video", "embed", "link", "interactive"]);
				const words = Utils.Fold(brackets.join(" ").replace(/[[\]]/g, " ")).replace(/[^\p{L}\p{N}]+/gu, " ").split(" ")
					.filter((w) => w && !kindWords.has(w));
				if (words.length) label = brackets.map((b) => b.replace(/^\[\s+/, "[").replace(/\s+\]$/, "]")).join(" ");
			}
		}
		const seen = it?._thumbTitle ? Utils.FillTemplate(DataService.Data.EmitTemplates.elements.media_list_item_row.context_row.title_note, { title: Utils.EscapeHtml(it._thumbTitle) }) : "";
		return NotesAndComments.redFlag(`${label} with no URL found — add the ${kind} source.${seen}`, run);
	}

	/**
	 * A media tag with no address whose NEXT item (blank lines skipped) is a media tag of a listed kind is the writer's
	 * request about that next element, not a missing source: its own words (the kind words aside) ship as the red
	 * Writers Note, and a bare tag («[Video Link]» before «[video link][item 28]») ships nothing. Null = not this form
	 * (the missing-source flag as before). Data elements.media_request_before_media; env MEDIAREQNEXT_OFF.
	 */
	static #requestBeforeMedia(it, bodyItems, i, kind, run) {
		const c = DataService.Data.EmitTemplates.elements?.media_request_before_media;
		if (!c || c.enabled === false) return null;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "MEDIAREQNEXT_OFF"]) return null;
		if (!(c.kinds ?? ["video"]).includes(kind) || !Array.isArray(bodyItems)) return null;
		let j = i + 1;
		while (j < bodyItems.length && bodyItems[j]?.type === "black" && !String(bodyItems[j].text ?? "").trim()) j++;
		const nx = bodyItems[j];
		if (!nx) return null;
		const RED = /\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu;
		// the next tag must carry the address — on its own line or the plain lines after it, where the video gathers it
		// (a run of address-less videos is each its own missing source)
		const addr = /https?:\/\/\S/;
		const hasAddr = (x) => (x?.block?.links ?? []).some((l) => String(l?.target ?? "").trim())
			|| addr.test(String(x?.text ?? "")) || addr.test(String(x?.blackAfter ?? ""));
		const tagNext = () => {
			if (nx.type !== "tag" || nx.parse?.instructionFragment) return false;
			if (!(c.next_tags ?? ["video"]).includes(String(nx.parse?.primary?.tag ?? "").toLowerCase())) return false;
			let found = hasAddr(nx);
			for (let k = j + 1; !found && k < bodyItems.length && bodyItems[k]?.type === "black"; k++) found = hasAddr(bodyItems[k]);
			return found;
		};
		// or the next line holds ONLY a video address — black, perhaps in (red) brackets — the line the video embeds from
		// («(https://www.youtube.com/watch?v=…)»); a red address the page never shows is not this form (address_line)
		const ac = c.address_line;
		const lineOn = !!ac && ac.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[ac.env ?? "MEDIAREQADDR_OFF"]);
		const addressLine = () => {
			if (!lineOn) return false;
			const black = String(nx.type === "tag" ? (nx.blackAfter ?? "") : (nx.text ?? ""));
			if (/\u{1f534}/u.test(black)) return false;
			if (nx.type === "tag" && /[\p{L}\p{N}]/u.test(String(nx.text ?? "").replace(RED, " "))) return false;
			const urls = black.match(/https?:\/\/\S+/g) ?? [];
			if (urls.length !== 1 || black.replace(/https?:\/\/\S+/g, " ").replace(/[\s()[\]]+/g, "")) return false;
			return new RegExp(ac.host_pattern ?? "youtu\\.?be|youtube\\.com|vimeo\\.com", "i").test(urls[0]);
		};
		if (!tagNext() && !addressLine()) return null;
		const text = String(it.text ?? "").replace(RED, " ").replace(/\s+/g, " ").trim();
		const kindWords = new Set(c.kind_words ?? ["insert", "video", "link", "embed", "clip", "item"]);
		const rest = Utils.Fold(text.replace(/[[\]]/g, " ")).replace(/[^\p{L}\p{N}]+/gu, " ").split(" ")
			.filter((w) => w && !kindWords.has(w) && !/^\d+$/.test(w));
		// the writer's timestamps («[Video 0:29- 0:46]») are words too (address_line.keep_pattern)
		const keep = lineOn && !!ac.keep_pattern && new RegExp(ac.keep_pattern).test(text);
		if (rest.length < (c.min_words ?? 2) && !keep) return [];
		return [NotesAndComments.redFlag(text, run, "cs")];
	}

	/**
	 * The next unconsumed item after an address-less video, when it is a line holding ONLY one red YouTube / Vimeo
	 * address (its black words brackets at most) — the address the writer typed for that video, which no other reader
	 * shows. Returns { item, url } or null; the caller consumes the item.
	 * Data elements.media_request_before_media.red_address_line; env MEDIAREDADDR_OFF.
	 */
	static #nextRedAddress(bodyItems, i, tpl) {
		const c = tpl.elements?.media_request_before_media?.red_address_line;
		if (!c || c.enabled === false || !Array.isArray(bodyItems)) return null;
		if (typeof process !== "undefined" && process.env && process.env[c.env ?? "MEDIAREDADDR_OFF"]) return null;
		const RED = /\u{1f534}\[RED TEXT\]|\[\/RED TEXT\]\u{1f534}/gu;
		for (let j = i + 1; j < bodyItems.length; j++) {
			const nx = bodyItems[j];
			if (!nx) return null;
			if (nx._consumed || nx.consumedBy !== undefined) continue;
			if (nx.type === "black" && !String(nx.text ?? "").trim()) continue;
			if (nx.type !== "tag" || nx.parse?.primary) return null;               // a parsed tag is its own element
			if (String(nx.blackAfter ?? "").replace(/[\s()[\]]+/g, "")) return null;
			const red = String(nx.text ?? "").replace(RED, " ");
			const urls = red.match(/https?:\/\/[^\s()[\]]+/g) ?? [];
			if (urls.length !== 1 || red.replace(/https?:\/\/[^\s()[\]]+/g, " ").replace(/[\s()[\]]+/g, "")) return null;
			if (!new RegExp(c.host_pattern ?? "youtu\\.?be|youtube\\.com|vimeo\\.com", "i").test(urls[0])) return null;
			return { item: nx, url: urls[0] };
		}
		return null;
	}

	/**
	 * THE VIDEO IN A LAYOUT-GRID CELL (body_region.layout_table_grid.cell_video; env CELLVIDEO_OFF). A grid cell’s «[video] <address>»
	 * part renders as the body path’s own embed — the Shorts form in a listed series, the YouTube frame, the generic frame — so the
	 * grid ships where the literal tag would have sent the whole table to the leak guard’s raw hand-off box. The address is the
	 * part’s own, else the table block’s first hyperlink target. Returns the embed HTML, or null when there is no address to embed
	 * (a login-walled address is the developer’s record, not a learner frame — the part stays text).
	 */
	static CellVideo(text, run, links = null) {
		const tpl = DataService.Data.EmitTemplates, cfg = tpl.body_region?.layout_table_grid?.cell_video;
		if (!cfg || cfg.enabled === false) return null;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "CELLVIDEO_OFF"]) return null;
		const acks = DataService.Data.AcksFormats.extraction_regexes;
		let url = (String(text ?? "").match(/https?:\/\/[^\s\]\)"<>\[]+/) ?? [])[0] ?? "";
		if (!url) url = (links ?? []).map((l) => l?.target).find((t) => /^https?:\/\//i.test(t || "")) ?? "";
		if (!url) return null;
		const videoId = url.match(new RegExp(acks.youtube_id))?.[1] ?? null;
		const sf = tpl.elements?.video_shorts_form, mtS = tpl.interactive_builders?.carousel?.media_table ?? {};
		const shortsForm = !!videoId && !!sf && sf.enabled !== false && !!mtS.shorts_embed
			&& !(typeof process !== "undefined" && process.env && process.env[sf.env ?? "VIDEOSHORT_OFF"])
			&& new RegExp(mtS.shorts_id_re ?? "youtube\\.com/shorts/([\\w-]{11})", "i").test(url)
			&& (sf.series ?? []).some((p) => String(run?.moduleCode ?? "").toUpperCase().startsWith(String(p).toUpperCase()));
		if (shortsForm) return Utils.FillTemplate(mtS.shorts_embed, { videoId });
		if (videoId) {
			let embed = Utils.FillTemplate(tpl.video.youtube, { videoId, params: "" });
			if (run?.conventions?.videoHost === "youtube") embed = embed.replace("youtube-nocookie.com", "youtube.com");
			return this.#applyVideoIcon(embed, run);
		}
		if (this.#loginWall(url)) return null;
		return this.#applyVideoIcon(Utils.FillTemplate(tpl.video.generic_iframe, { url: Utils.EscapeHtml(url) }), run);
	}

	static #applyVideoIcon(embed, run) {
		return this.#videoIconGroup(run) ? embed.replace('class="videoSection ', 'class="videoSection icon ') : embed;
	};

	/**
	 * The module's phase|template group («BLL2|Standard») from Module_Structure_Index.module_meta — the key the
	 * per-group audio form reads (audio.request_button.groups). Empty when the module has no entry.
	 * @param {ConversionRun} run - the current conversion run (run.moduleCode)
	 * @returns {string} "<phase>|<template_type>", or "" when either is unknown
	 */
	static #moduleGroup(run) {
		const m = (DataService.Data.ModuleStructureIndex?.module_meta || {})[run?.moduleCode] || {};
		return m.phase && m.template_type ? `${m.phase}|${m.template_type}` : "";
	};

	/**
	 * The icon-group decision, shared by the per-embed replace above
	 * and the page-level post-pass below. The cascade is SERIES first (the
	 * module's own product line), then the subject|template fallback:
	 *   1. a series in `icon_series`  → icon
	 *   2. a series in `plain_series` → plain (the carve-out that lets a
	 *      subject-level group solidify while its plain-majority series —
	 *      NCEA1's PHE10 / HES10 — keep the plain form)
	 *   3. else the module's subject|template in `icon_subject_template` → icon
	 * Returns false whenever the rule is off (data `enabled:false` or env
	 * VIDEOICON_OFF), so every caller stays plain together.
	 */
	static #videoIconGroup(run) {
		const rule = DataService.Data.EmitTemplates.video?.icon_rule;
		if (!rule || rule.enabled === false) return false;
		if (typeof process !== "undefined" && process.env && process.env.VIDEOICON_OFF) return false;
		const code = run?.moduleCode;
		if (!code) return false;
		const m = (DataService.Data.ModuleStructureIndex?.module_meta || {})[code] || {};
		let series = m.series;
		if (!series) {
			const g = /^([A-Za-z]+)(\d+)/.exec(code);
			series = g ? g[1] + g[2].slice(0, 2) : null;   // prefix + first two digits (fallback)
		}
		// the registry's extension (series and groups mined after its base lists) joins them unless its env is set
		const ext = rule.extension;
		const extOn = !!ext && ext.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[ext.env || "ICONEXT_OFF"]);
		const iconSeries = [...(rule.icon_series || []), ...(extOn ? ext.icon_series || [] : [])];
		const iconGroups = [...(rule.icon_subject_template || []), ...(extOn ? ext.icon_subject_template || [] : [])];
		if (iconSeries.includes(series)) return true;
		if ((rule.plain_series || []).includes(series)) return false;
		const st = (m.subject && m.template_type) ? `${m.subject}|${m.template_type}` : null;
		return !!(st && iconGroups.includes(st));
	};

	/**
	 * THE WIDGET-EMBEDDED VIDEO FOLLOWS THE ICON RULE. `#applyVideoIcon`
	 * runs at `media()`, so a video emitted by a widget builder — a carousel
	 * slide, an accordion / tab / clickDrop panel, the bilingual builder — would
	 * stay plain in an icon-group module, where the gold puts `icon` on those too.
	 * This post-pass runs LAST in ContentConverter's final-body chain and adds the
	 * token to every `class="videoSection …"` in the body that lacks it, so
	 * every emitter is covered at one point. Idempotent (a class list that
	 * already holds `icon` is untouched). Data
	 * `video.icon_rule.widget_embedded {enabled, env_off}`; env
	 * VIDEOICONWIDGET_OFF turns the post-pass off alone, VIDEOICON_OFF the
	 * whole rule.
	 */
	static videoIconPostpass(bodyHtml, run) {
		const cfg = DataService.Data.EmitTemplates.video?.icon_rule?.widget_embedded;
		if (!cfg || cfg.enabled === false) return bodyHtml;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env_off || "VIDEOICONWIDGET_OFF"]) return bodyHtml;
		if (!bodyHtml || bodyHtml.indexOf("videoSection") < 0) return bodyHtml;
		if (!this.#videoIconGroup(run)) return bodyHtml;
		return bodyHtml.replace(/class="([^"]*)"/g, (whole, cls) => {
			const toks = cls.split(/\s+/).filter(Boolean);
			if (!toks.includes("videoSection") || toks.includes("icon")) return whole;
			const i = toks.indexOf("videoSection");
			toks.splice(i + 1, 0, "icon");
			return `class="${toks.join(" ")}"`;
		});
	};

	/**
	 * Strips a media-reference URL, and any now-empty / orphaned parenthesis
	 * left behind by removing it, out of a media caption. Writers often paste
	 * a reference URL wrapped in parentheses right next to their caption text
	 * (e.g. "A red panda eating bamboo (https://...)"), but the reference
	 * site never ships that URL — or an empty "()"/"( )" wrapper, or a lone
	 * stray ")" or "(" — as visible caption text. Only EMPTY parenthesis
	 * pairs and ISOLATED single parens are removed here; a genuine
	 * parenthetical remark inside real prose, like "(this is important)", is
	 * always preserved untouched.
	 *
	 * @param {string} text - the raw caption text (may contain a reference URL)
	 * @returns {string} the cleaned caption text, whitespace-normalised
	 * The URL strip itself always runs, unconditionally. The paren cleanup
	 * is behind data flag elements.media_url_paren_strip and env toggle
	 * MEDIAPAREN_OFF (disables just the paren cleanup, leaving the URL strip
	 * active).
	 */
	static stripMediaResidue(text) {
		let s = String(text ?? "");
		const parenOn = (DataService.Data.EmitTemplates.elements?.media_url_paren_strip?.enabled !== false)
			&& !(typeof process !== "undefined" && process.env && process.env.MEDIAPAREN_OFF);
		// (url) → remove including its wrapper parens, then any remaining bare url
		// brackets that open and close inside the address are part of it (media_url_paren_strip.balanced; env MEDIAURLBAL_OFF)
		const bal = DataService.Data.EmitTemplates.elements?.media_url_paren_strip?.balanced;
		const bare = bal && bal.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[bal.env ?? "MEDIAURLBAL_OFF"])
			? /https?:\/\/(?:\([^\s()\]"<>]*\)|[^\s\]\)"<>])+/g : /https?:\/\/[^\s\]\)"<>]+/g;
		// a bracketed NOTE that holds the address — «Augmentative and Alternative Communication (an example of an image https://… )»,
		// XDLS908 — is the writer's note on where the picture comes from: the whole bracket goes, not just its address (the address
		// cut alone left «(an example of an image»). Data media_url_paren_strip.note_with_url; env MEDIAURLNOTE_OFF.
		const nwu = DataService.Data.EmitTemplates.elements?.media_url_paren_strip?.note_with_url;
		if (nwu && nwu.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[nwu.env ?? "MEDIAURLNOTE_OFF"]))
			s = s.replace(/\s*\([^()]*?\S\s+https?:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*[^()]*\)/g, "");
		s = s.replace(/\(\s*https?:\/\/[^\s)]+\s*\)/g, " ")
			.replace(bare, "");
		if (parenOn) {
			s = s.replace(/\(\s*\)/g, "")                        // empty ()
				.replace(/(^|[\n\s])\)+(?=[\n\s]|$)/g, "$1")    // orphan )
				.replace(/(^|[\n\s])\(+(?=[\n\s]|$)/g, "$1");   // orphan (
		}
		return s.replace(/[ \t]+/g, " ").replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{2,}/g, "\n").trim();
	};

	/**
	 * Gathers an element's "following black text" — the tag's own trailing
	 * text (blackAfter) plus any plain black content items that directly
	 * follow it in the page's item list. This is where writers most
	 * commonly put a media element's caption: not inside the tag itself, but
	 * as one or more ordinary paragraphs immediately after it. Each
	 * following item that gets swept up this way is marked _consumed, so the
	 * page's main render loop knows to skip it and doesn't render it a
	 * second time as a separate, stray paragraph.
	 *
	 * @param {Object} it - the current content item (the tag whose following
	 *        text is being gathered)
	 * @param {Object[]} bodyItems - the page's flat list of content items
	 * @param {number} i - this item's index within bodyItems
	 * @returns {string} the combined following text, newline-separated
	 */
	/**
	 * elements.external_link_video_embed: is the rule live? (data flag + env LINKVID_OFF)
	 */
	static LinkVideoEmbedOn(tpl) {
		const cfg = tpl.elements?.external_link_video_embed;
		return !!(cfg && cfg.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[cfg.env ?? "LINKVID_OFF"]));
	};

	/**
	 * The VIDEO-url test shared by both seams: a youtube watch / shorts / embed id,
	 * youtu.be, or a vimeo video id (a channel or user page is NOT a video). Falls back to the
	 * buttons.video_destination.host_match so the two rules can never disagree.
	 */
	static LinkVideoHost(tpl) {
		const pat = tpl.elements?.external_link_video_embed?.host_match
			?? tpl.buttons?.video_destination?.host_match
			?? "youtube\\.com/(?:watch\\?|shorts/|embed/)|youtu\\.be/|vimeo\\.com/(?:video/)?\\d";
		return new RegExp(pat, "i");
	};

	/**
	 * The url-only test shared by both seams: the link item's WHOLE PARAGRAPH (its
	 * docx block) carries no visible words once the red tag spans, the urls and the bold
	 * markers are removed — the form the gold embeds. `blackAfter` alone
	 * is NOT enough: a trailing "[link] URL" after a prose sentence ("If you need help reading
	 * the bar chart then click on this link to watch a video [link] https://…" — HPRE203,
	 * TEFUN07, XDLS908) has an empty blackAfter but many visible words before the tag, and
	 * the gold anchors that phrase inline (the prose form the class excludes).
	 */
	static LinkVideoUrlOnly(it) {
		const RED = /\u{1f534}\[RED TEXT\][\s\S]*?\[\/RED TEXT\]\u{1f534}/gu;
		const src = it?.block?.text != null ? String(it.block.text) : String(it?.blackAfter ?? "");
		return !src.replace(RED, " ").replace(/https?:\/\/[^\s\]\)"<>]+/g, " ").replace(/\*/g, "").trim();
	};

	/**
	 * Seam B — the next unconsumed item after a url-less media element, when it is a
	 * url-only [link]-family TAG item carrying a VIDEO url. Walks over already-consumed items and
	 * blank black lines; stops at the first other item. Returns { item, url } or null. The
	 * caller consumes the item.
	 */
	static FollowingVideoLinkTag(bodyItems, i, tpl) {
		if (!this.LinkVideoEmbedOn(tpl) || tpl.elements?.external_link_video_embed?.media_follow === false) return null;
		const host = this.LinkVideoHost(tpl);
		const _re = /https?:\/\/[^\s\]\)"<>]+/;
		for (let j = i + 1; j < bodyItems.length; j++) {
			const nx = bodyItems[j];
			if (!nx) return null;
			if (nx._consumed || nx.consumedBy !== undefined) continue;
			if (nx.type === "black" && !String(nx.text ?? "").trim()) continue;
			if (nx.type !== "tag") return null;
			const isExt = nx.parse?.primary?.tag === "external link"
				|| (nx.parse?.tags ?? []).some((t) => t.tag === "external link");
			if (!isExt) return null;
			const ba = String(nx.blackAfter ?? "");
			const url = nx.block?.links?.[0]?.target ?? (ba.match(_re)?.[0] ?? "");
			if (!url || !host.test(url)) return null;
			if (!this.LinkVideoUrlOnly(nx)) return null;   // a titled / prose link stays a link
			return { item: nx, url };
		}
		return null;
	};

	static gatherFollowing(it, bodyItems, i) {
		let text = it.blackAfter ?? "";
		// KB c75 (body_region.gathered_links): the gathered items' own hyperlinks, recorded beside the text
		// so a caller can weave them (#element's body default, the callout content) — read-only here
		const links = [...(it.block?.links ?? [])];
		for (let j = i + 1; j < bodyItems.length; j++) {
			const next = bodyItems[j];
			if (next.type !== "black" || next.consumedBy !== undefined) break;
			text += `\n${next.text}`;
			next._consumed = true;
			for (const l of (next.block?.links ?? [])) links.push(l);
		}
		it._gatheredLinks = links;
		return text;
	};

	/**
	 * THE TITLE-ANCHORED VIDEO LINE. Of `links` (block.links: one {text, target}
	 * per Word run), the YouTube / Vimeo links whose words — the consecutive runs
	 * of one target joined — make a WHOLE line of `text` (bold / italic /
	 * underline markers, a leading bullet and closing punctuation ignored): the
	 * writer's video reference typed as a titled line. `merged` holds one link per
	 * such line ({text: the joined words, target}), `runs` the run records it
	 * replaces. Both empty when elements.title_video_line_embed is off (env
	 * TITLEVIDEO_OFF) — the caller then keeps its links as they are.
	 *
	 * @param {Array<Object>} links - the block / gathered links
	 * @param {string} text - the text those links sit in
	 * @returns {{merged: Array<Object>, runs: Set<Object>}}
	 */
	static WholeLineVideoLinks(links, text) {
		const none = { merged: [], runs: new Set() };
		const cfg = DataService.Data.EmitTemplates.elements?.title_video_line_embed;
		if (!cfg || cfg.enabled === false) return none;
		if (typeof process !== "undefined" && process.env && process.env[cfg.env || "TITLEVIDEO_OFF"]) return none;
		if (!Array.isArray(links) || !links.length || !text) return none;
		const hostRe = new RegExp(cfg.host_pattern ?? "youtube\\.com/(?:watch\\?|shorts/|embed/|live/)|youtu\\.be/|vimeo\\.com/(?:video/)?\\d", "i");
		const fold = (s) => String(s ?? "").replace(/\*\*|__|\*/g, "").replace(/^[\s•·]+/, "")
			.replace(/[\s.:;,]+$/, "").replace(/\s+/g, " ").trim().toLowerCase();
		const lines = new Set(String(text).split("\n").map(fold).filter(Boolean));
		const out = { merged: [], runs: new Set() };
		for (let i = 0; i < links.length; i++) {
			const target = String(links[i]?.target ?? "").trim();
			if (!hostRe.test(target)) continue;
			let words = String(links[i]?.text ?? ""), j = i + 1;
			while (j < links.length && String(links[j]?.target ?? "").trim() === target) words += String(links[j++]?.text ?? "");
			const w = fold(words);
			if (w && !/^(?:https?:|www\.)/.test(w) && lines.has(w)) {
				out.merged.push({ text: words.replace(/\s+/g, " ").trim(), target });
				for (let k = i; k < j; k++) out.runs.add(links[k]);
			}
			i = j - 1;
		}
		return out;
	};
}

// Node module export; browsers ignore it.
if (typeof module !== "undefined") module.exports = { MediaBuilder };
