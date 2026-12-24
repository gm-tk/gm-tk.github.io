/**
 * MediaListParser.js
 * ===========================================================================
 * WHAT THIS FILE DOES:
 * Finds the media table in an extracted docx (standalone Media List file or
 * embedded in a combined WT+media-list doc), interprets its columns, drops
 * the non-item rows, and returns clean media item objects for AcksBuilder.
 *
 * WHY SEPARATE FILE:
 * One concern: "media table → items". It knows nothing about ack formats
 * (AcksBuilder's job) and nothing about XML (DocxExtractor's job).
 *
 * DATA THIS FILE READS:
 * Input_Doc_Rules.json media_table — column header aliases, the example-row
 * and reminder-row discard signatures, the rels-over-visible-text rule.
 * New column heading spotted in the wild = one alias added there.
 *
 * THE ONE RULE THAT BURNS PEOPLE:
 * Writer-pasted URLs live in word/_rels/document.xml.rels, NOT the visible
 * cell text (which Word truncates). DocxExtractor already resolved rels
 * into each table block's links — we ALWAYS prefer a rel target whose
 * visible text appears in the row over the bare cell text.
 * ===========================================================================
 */

class MediaListParser {

	/**
	 * Strips the red-run markers from a cell's text.
	 *
	 * WHY: in COMBINED WT+media-list templates the media table's header row
	 * (and often the cell values) are red-wrapped — writers type them in the
	 * template's red style — so the raw cell reads
	 * "🔴[RED TEXT] Item No. [/RED TEXT]🔴". Verified on ANZH205/AGH1008
	 * (12/06/26): without this strip, NO combined template's media table is
	 * ever recognised. Standalone Media List files have plain black headers.
	 */
	static #cleanCell(text) {
		// The extractor's **bold** / *italic*
		// markers are not cell content — a writer who typed the header cells bold
		// (`**Item No.**`, BLL120–BLL123; BLL120 every data cell too) would otherwise get NO
		// media list parsed at all, because the header fold would never match an alias. Data
		// media_table.strip_markers; env MLMARKERS_OFF (the markers are left in).
		const sm = DataService.Data.InputDocRules.media_table?.strip_markers;
		const strip = !!sm && sm.enabled !== false
			&& !(typeof process !== "undefined" && process.env && process.env[sm.env ?? "MLMARKERS_OFF"]);
		let t = (text ?? "")
			.replace(/\u{1f534}/gu, "")
			.replace(/\[\/?RED TEXT\]/g, "");
		if (strip) t = t.replace(/\*+/g, "");   // the * markers only — an underscore is a URL character (Pita_Sharples)
		return t.replace(/\s+/g, " ").trim();
	};

	/**
	 * Finds the media table among a document's blocks.
	 *
	 * HOW: a table qualifies when its first row matches at least
	 * min_header_matches of the column families (folded comparison).
	 *
	 * DATA SHAPE RETURNED:
	 * { block: tableBlock, columnMap: { item_no, wt_page, item_type,
	 *   description, source, url, ecr } }
	 * — columnMap maps each column family (Input_Doc_Rules.json
	 * media_table.columns) to the CELL INDEX it lives at in THIS table's
	 * rows; a family the header row doesn't contain is simply absent from
	 * columnMap (never a fabricated index).
	 *
	 * @param {Object[]} blocks - extracted blocks (any document)
	 * @returns {Object|null} { block, columnMap } or null when absent
	 */
	static FindMediaTable(blocks) {
		const rules = DataService.Data.InputDocRules.media_table;

		for (const block of blocks) {
			if (block.kind !== "table" || !block.rows.length) continue;
			const headerCells = block.rows[0].map((c) =>
				Utils.Fold(this.#cleanCell(c)).replace(/[.]/g, ""));

			// map column family → cell index, by alias lookup
			const columnMap = {};
			for (const [family, def] of Object.entries(rules.columns)) {
				const idx = headerCells.findIndex((cell) =>
					def.aliases.some((a) => cell === a.replace(/[.]/g, "")));
				if (idx >= 0) columnMap[family] = idx;
			}

			if (Object.keys(columnMap).length >= rules.min_header_matches) {
				return { block, columnMap, more: this.#laterTables(blocks, block, rules) };
			}
		}
		return null;
	};

	/**
	 * THE MEDIA LIST SPLIT INTO ONE TABLE PER LESSON (CEDW501): the later tables that carry the same headings, and a
	 * heading-less table of the same width whose first cells are item numbers, are part of the one list. Data
	 * media_table.split_tables; env MLSPLIT_OFF.
	 * @returns {{block: Object, from: number}[]} each later table and the row its items start at
	 */
	static #laterTables(blocks, first, rules) {
		const cfg = rules.split_tables;
		if (!cfg || cfg.enabled === false || (typeof process !== "undefined" && process.env && process.env[cfg.env ?? "MLSPLIT_OFF"])) return [];
		const head = (b) => (b.rows?.[0] ?? []).map((c) => Utils.Fold(this.#cleanCell(c)).replace(/[.]/g, "")).join("|");
		const want = head(first), width = first.rows[0].length, out = [];
		for (let k = blocks.indexOf(first) + 1; k > 0 && k < blocks.length; k++) {
			const b = blocks[k];
			// the same first headings, whatever the last ones say (split_tables.same_first_columns; env MLSPLITCOLS_OFF)
			const sc = cfg.same_first_columns;
			if (sc && sc.enabled !== false && !(typeof process !== "undefined" && process.env && process.env[sc.env]) && b.kind === "table" && b.rows?.length && head(b) !== want
				&& width >= sc.min && b.rows[0].length >= sc.min && head(b).split("|").slice(0, sc.min).join("|") === want.split("|").slice(0, sc.min).join("|")) { out.push({ block: b, from: 1 }); continue; }
			if (b.kind !== "table" || !b.rows?.length || b.rows[0].length !== width) continue;
			if (head(b) === want) out.push({ block: b, from: 1 });
			else if (b.rows.every((r) => !r.length || r.length === width) && new RegExp(cfg.item_no_pattern).test(this.#cleanCell(b.rows[0][0]))) out.push({ block: b, from: 0 });
		}
		return out;
	};

	/**
	 * Parses the found media table into item objects.
	 *
	 * WHAT IT RETURNS (one per genuine row):
	 * {
	 *   itemNo: "3", wtPage: 13, itemType: "video",
	 *   description: "Being a school principal in the 80's vs today",
	 *   source: "Youtube",
	 *   url: "https://www.youtube.com/watch?v=…",   ← rel target preferred
	 *   ecr: "", rowIndex: 4
	 * }
	 *
	 * REAL SAMPLE ROW (OSAH401 Media List):
	 *   1 | 11 | video | Think Time: How does Cyberbullying… | Youtube | https://…
	 *
	 * @param {Object} found - FindMediaTable() result
	 * @returns {Object[]} items (discard rows removed)
	 */
	static ParseItems(found) {
		const rules = DataService.Data.InputDocRules.media_table;
		const { columnMap } = found;
		const items = [];
		// the first table, then any later tables of a list split into one table per lesson
		for (const { block, from } of [{ block: found.block, from: 1 }, ...(found.more ?? [])]) {

		// links from DocxExtractor, captured PER ROW (block.rowLinks) so a
		// row only ever sees its own hyperlinks. (An earlier pooled-links
		// version matched every iStock row to the first URL in the table —
		// the per-row capture removes the guesswork entirely.)
		const rowLinks = block.rowLinks ?? [];

		for (let r = from; r < block.rows.length; r++) {   // the header row is skipped where the table has one
			const cells = DocxExtractor.StripPastedCells(block.rows[r]);   // a pasted thumbnail's line is never an item's words

			// --- discard: merged/spanning reminder rows + reminder text ---
			if (cells.length <= 1) continue;
			const firstFolded = Utils.Fold(this.#cleanCell(cells[0]));
			if (firstFolded.startsWith("reminder")) continue;

			// --- discard: completely empty rows --------------------------
			if (cells.every((c) => !this.#cleanCell(c))) continue;

			const cell = (family) => (columnMap[family] !== undefined
				? this.#cleanCell(cells[columnMap[family]]) : "");

			// --- discard: the template's worked example row ---------------
			const itemNo = cell("item_no");
			const description = cell("description");
			const isExample = Utils.Fold(itemNo) === "example"
				|| rules.discard_rows.example_row.example_signatures.some(
					(sig) => Utils.Fold(description).includes(sig));
			if (isExample) continue;

			// --- URL: ALWAYS prefer this row's rel target over the visible
			// cell text (which Word truncates). One link in the row = it is
			// the URL; several = pick the one anchored in the URL column
			// (its visible text appears in the url cell), else the first.
			let url = cell("url");
			const ownLinks = rowLinks[r] ?? [];
			if (ownLinks.length === 1) {
				url = ownLinks[0].target;
			} else if (ownLinks.length > 1) {
				const inUrlCell = ownLinks.find((l) => l.text && url.includes(l.text.slice(0, 20)));
				url = (inUrlCell ?? ownLinks[0]).target;
			}

			items.push({
				itemNo,
				wtPage: parseInt(cell("wt_page"), 10) || null,
				itemType: cell("item_type"),
				description,
				source: cell("source"),
				url,
				ecr: cell("ecr"),
				rowIndex: r,
				links: ownLinks,   // every address of the row (url is the one its acknowledgement uses)
				// the row's visible words, every cell (the URL cell's typed text included — a crop the writer typed
				// beside the address, «URL / (2:54-3:17)», is read from here by the video embed's time range)
				rowText: cells.map((c) => this.#cleanCell(c)).join(" ║ "),
			});
		}
		}
		return items;
	};
}

// Node export hook; browsers ignore it.
if (typeof module !== "undefined") module.exports = { MediaListParser };
