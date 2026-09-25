import { createHash } from "node:crypto";
import { type BencodeValue, decode, extractInfoBytes } from "@/torrent/parser.ts";
import type { FileInfo } from "@/torrent/types.ts";

const HASH_LENGTH = 20;
const PADDING_SEGMENT = /^(?:\.pad|_____padding_file|pad)/;
const SIZE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

const decoder = new TextDecoder();

type BencodeDict = { [key: string]: BencodeValue };

export interface PieceFileRange {
	fileIndex: number;
	file: FileInfo;
	begin: number;
	length: number;
}

function isDict(value: BencodeValue | undefined): value is BencodeDict {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		!(value instanceof Uint8Array)
	);
}

function requireDict(value: BencodeValue | undefined, field: string): BencodeDict {
	if (!isDict(value)) throw new Error(`Torrent ${field} must be a dictionary`);
	return value;
}

function requireBytes(value: BencodeValue | undefined, field: string): Uint8Array {
	if (!(value instanceof Uint8Array)) throw new Error(`Torrent ${field} must be a byte string`);
	return value;
}

function requireInt(value: BencodeValue | undefined, field: string): number {
	if (typeof value !== "number" || !Number.isInteger(value))
		throw new Error(`Torrent ${field} must be an integer`);
	return value;
}

function readText(value: BencodeValue | undefined, field: string): string {
	return decoder.decode(requireBytes(value, field));
}

function readLength(value: BencodeValue | undefined, field: string): number {
	const length = requireInt(value, field);
	if (length < 0) throw new Error(`Torrent ${field} must not be negative`);
	return length;
}

function readPathSegments(value: BencodeValue | undefined, field: string): string {
	if (!Array.isArray(value) || value.length === 0)
		throw new Error(`Torrent ${field} must be a non-empty list of path segments`);
	return value
		.map((segment, index) => {
			const text = readText(segment, `${field}[${index}]`);
			if (text === "" || text === "." || text === "..")
				throw new Error(`Torrent ${field} contains an invalid path segment: "${text}"`);
			if (/[/\\\0]/.test(text))
				throw new Error(`Torrent ${field} contains an unsafe path segment: "${text}"`);
			return text;
		})
		.join("/");
}

function isPaddingPath(path: string): boolean {
	return path.split("/").some((segment) => PADDING_SEGMENT.test(segment));
}

function readAnnounceList(dict: BencodeDict): string[][] {
	const tiers: string[][] = [];
	const list = dict["announce-list"];

	if (Array.isArray(list)) {
		for (const tier of list) {
			if (!Array.isArray(tier)) continue;
			const urls: string[] = [];
			for (const entry of tier) {
				if (!(entry instanceof Uint8Array)) continue;
				const url = decoder.decode(entry);
				if (url.length > 0 && !urls.includes(url)) urls.push(url);
			}
			if (urls.length > 0) tiers.push(urls);
		}
	}

	if (tiers.length === 0 && dict.announce instanceof Uint8Array) {
		const url = decoder.decode(dict.announce);
		if (url.length > 0) tiers.push([url]);
	}
	return tiers;
}

function readAttr(info: BencodeDict): string {
	return info.attr instanceof Uint8Array ? decoder.decode(info.attr) : "";
}

export class TorrentMetadata {
	readonly name: string;
	readonly infoHash: Uint8Array;
	readonly pieceLength: number;
	readonly pieces: Uint8Array;
	readonly pieceCount: number;
	readonly lastPieceLength: number;
	readonly totalSize: number;
	readonly files: FileInfo[];
	readonly multiFile: boolean;
	readonly isPrivate: boolean;
	readonly comment: string | null;
	readonly createdBy: string | null;
	readonly creationDate: number | null;
	readonly announceList: string[][];
	readonly announceUrls: string[];

	constructor(decoded: BencodeValue, rawBytes: Uint8Array) {
		const dict = requireDict(decoded, "file");
		const info = requireDict(dict.info, "info dictionary");

		this.name = readText(info.name, "info.name");
		if (this.name.length === 0) throw new Error("Torrent info.name must not be empty");

		this.pieceLength = requireInt(info["piece length"], "info.piece length");
		if (this.pieceLength <= 0) {
			throw new Error("Torrent info.piece length must be greater than zero");
		}

		this.pieces = requireBytes(info.pieces, "info.pieces");
		if (this.pieces.length === 0 || this.pieces.length % HASH_LENGTH !== 0)
			throw new Error(
				`Torrent info.pieces must be a non-zero multiple of ${HASH_LENGTH} bytes, got ${this.pieces.length}`,
			);
		this.pieceCount = this.pieces.length / HASH_LENGTH;

		this.infoHash = new Uint8Array(createHash("sha1").update(extractInfoBytes(rawBytes)).digest());

		this.isPrivate = info.private === 1;
		this.comment = info.comment instanceof Uint8Array ? decoder.decode(info.comment) : null;
		this.createdBy =
			info["created by"] instanceof Uint8Array ? decoder.decode(info["created by"]) : null;
		this.creationDate = typeof info["creation date"] === "number" ? info["creation date"] : null;

		this.announceList = readAnnounceList(dict);
		this.announceUrls = this.announceList
			.flat()
			.filter((url, index, all) => all.indexOf(url) === index);

		this.multiFile = info.files !== undefined;
		this.files = this.multiFile
			? readMultiFileEntries(info.files, readAttr(info))
			: [{ path: this.name, length: readLength(info.length, "info.length"), offset: 0 }];

		let totalSize = 0;
		for (const file of this.files) totalSize += file.length;
		this.totalSize = totalSize;

		if (this.totalSize <= 0) throw new Error("Torrent has no content");

		const expectedPieces = Math.ceil(this.totalSize / this.pieceLength);
		if (expectedPieces !== this.pieceCount)
			throw new Error(
				`Torrent declares ${this.pieceCount} pieces but ${this.totalSize} bytes at ${this.pieceLength} bytes per piece needs ${expectedPieces}`,
			);

		this.lastPieceLength = this.totalSize - (this.pieceCount - 1) * this.pieceLength;
	}

	static fromTorrentBytes(rawBytes: Uint8Array): TorrentMetadata {
		return new TorrentMetadata(decode(rawBytes), rawBytes);
	}

	get infoHashHex(): string {
		return Buffer.from(this.infoHash).toString("hex");
	}

	pieceSize(pieceIndex: number): number {
		this.assertPieceIndex(pieceIndex);
		return pieceIndex === this.pieceCount - 1 ? this.lastPieceLength : this.pieceLength;
	}

	pieceOffset(pieceIndex: number): number {
		this.assertPieceIndex(pieceIndex);
		return pieceIndex * this.pieceLength;
	}

	pieceHash(pieceIndex: number): Uint8Array {
		this.assertPieceIndex(pieceIndex);
		return this.pieces.subarray(pieceIndex * HASH_LENGTH, (pieceIndex + 1) * HASH_LENGTH);
	}

	pieceToFileRanges(pieceIndex: number): PieceFileRange[] {
		this.assertPieceIndex(pieceIndex);

		const pieceStart = pieceIndex * this.pieceLength;
		const pieceEnd = pieceStart + this.pieceSize(pieceIndex);
		const ranges: PieceFileRange[] = [];

		for (let fileIndex = this.findFileAt(pieceStart); fileIndex < this.files.length; fileIndex++) {
			const file = this.files[fileIndex];
			if (file === undefined || file.offset >= pieceEnd) break;
			if (file.length === 0) continue;

			const from = Math.max(pieceStart, file.offset);
			const to = Math.min(pieceEnd, file.offset + file.length);
			if (to > from) ranges.push({ fileIndex, file, begin: from - file.offset, length: to - from });
		}
		return ranges;
	}

	formatSize(bytes: number): string {
		let value = bytes;
		let unit = 0;
		while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
			value /= 1024;
			unit++;
		}
		const text = unit === 0 ? String(value) : value.toFixed(2).replace(/\.?0+$/, "");
		return `${text} ${SIZE_UNITS[unit]}`;
	}

	formatPieceLength(): string {
		return this.formatSize(this.pieceLength);
	}

	summary(): string {
		const lines = [
			`Name:        ${this.name}`,
			`Info hash:   ${this.infoHashHex}`,
			`Size:        ${this.formatSize(this.totalSize)} (${this.totalSize} bytes)`,
			`Pieces:      ${this.pieceCount} x ${this.formatPieceLength()}`,
			`Last piece:  ${this.formatSize(this.lastPieceLength)}`,
			`Files:       ${this.files.length}${this.multiFile ? " (multi-file)" : " (single-file)"}`,
			`Private:     ${this.isPrivate}`,
			`Trackers:    ${this.announceUrls.length}`,
		];
		for (const url of this.announceUrls) lines.push(`  - ${url}`);
		return lines.join("\n");
	}

	logSummary(): void {
		console.log(this.summary());
	}

	private assertPieceIndex(pieceIndex: number): void {
		if (!Number.isInteger(pieceIndex) || pieceIndex < 0 || pieceIndex >= this.pieceCount)
			throw new RangeError(`Piece index ${pieceIndex} is out of range (0-${this.pieceCount - 1})`);
	}

	private findFileAt(byteOffset: number): number {
		let low = 0;
		let high = this.files.length - 1;
		let result = this.files.length;

		while (low <= high) {
			const mid = (low + high) >> 1;
			const file = this.files[mid];
			if (file === undefined) break;
			if (file.offset + file.length > byteOffset) {
				result = mid;
				high = mid - 1;
			} else low = mid + 1;
		}
		return result;
	}
}

function readMultiFileEntries(value: BencodeValue | undefined, attr: string): FileInfo[] {
	const entries = value;
	if (!Array.isArray(entries) || entries.length === 0)
		throw new Error("Torrent info.files must be a non-empty list");

	const paddingAllowed = attr.includes("p");
	const files: FileInfo[] = [];
	let offset = 0;

	for (const [index, entry] of entries.entries()) {
		const file = requireDict(entry, `info.files[${index}]`);
		const length = readLength(file.length, `info.files[${index}].length`);
		const path = readPathSegments(file.path, `info.files[${index}].path`);
		const padding = paddingAllowed && length === 0 && isPaddingPath(path);
		files.push({ path, length, offset, padding });
		offset += length;
	}
	return files;
}
