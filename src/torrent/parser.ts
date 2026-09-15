export type BencodeValue =
	| string
	| number
	| Uint8Array
	| BencodeValue[]
	| { [key: string]: BencodeValue };

const decoder = new TextDecoder();
const encoder = new TextEncoder();

// <len>:<bytes>
function parseByteString(data: Uint8Array, i: number): [Uint8Array, number] {
	const colon = data.indexOf(0x3a, i); // ':'
	if (colon === -1) throw new Error("Invalid string: missing separator");
	const digits = decoder.decode(data.subarray(i, colon));
	if (!/^\d+$/.test(digits)) throw new Error("Invalid string: non-digit length");
	const len = Number(digits);
	const start = colon + 1;
	if (start + len > data.length) throw new Error("Invalid string: length exceeds data");
	return [data.slice(start, start + len), start + len];
}

// <len>:<str>
function parseString(data: Uint8Array, i: number): [string, number] {
	const [bytes, next] = parseByteString(data, i);
	return [decoder.decode(bytes), next];
}

// i<num>e — i points at the first digit
function parseInteger(data: Uint8Array, i: number): [number, number] {
	const end = data.indexOf(0x65, i); // 'e'
	if (end === -1) throw new Error("Unterminated integer");
	return [Number(decoder.decode(data.subarray(i, end))), end + 1];
}

// l<items>e
function parseList(data: Uint8Array, i: number): [BencodeValue[], number] {
	i++;
	const arr: BencodeValue[] = [];
	while (data[i] !== 0x65) {
		const [val, next] = parseAny(data, i);
		arr.push(val);
		i = next;
	}
	return [arr, i + 1];
}

// d<key><value>...e
function parseDict(data: Uint8Array, i: number): [{ [key: string]: BencodeValue }, number] {
	i++;
	const dict: { [key: string]: BencodeValue } = {};
	while (data[i] !== 0x65) {
		const [key, afterKey] = parseString(data, i);
		const [val, next] = parseAny(data, afterKey);
		dict[key] = val;
		i = next;
	}
	return [dict, i + 1];
}

function parseAny(data: Uint8Array, i: number): [BencodeValue, number] {
	const byte = data[i];
	if (byte === undefined) throw new Error(`Unexpected end at index ${i}`);
	if (byte === 0x69) return parseInteger(data, i + 1);
	if (byte === 0x6c) return parseList(data, i);
	if (byte === 0x64) return parseDict(data, i);
	if (byte >= 48 && byte <= 57) return parseByteString(data, i);
	throw new Error(`Invalid bencode at index ${i}`);
}

export function decode(data: Uint8Array): BencodeValue {
	const [value, next] = parseAny(data, 0);
	if (next < data.length) throw new Error(`Extra data at index ${next}`);
	return value;
}

// skip a bencode value, return index just past it
function skipValue(data: Uint8Array, i: number): number {
	const byte = data[i];
	if (byte === undefined) throw new Error(`Unexpected end at index ${i}`);
	if (byte === 0x69) return parseInteger(data, i + 1)[1];
	if (byte === 0x6c) {
		i++;
		while (data[i] !== 0x65) i = skipValue(data, i);
		return i + 1;
	}
	if (byte === 0x64) {
		i++;
		while (data[i] !== 0x65) {
			i = skipValue(data, i); // key
			i = skipValue(data, i); // value
		}
		return i + 1;
	}
	if (byte >= 48 && byte <= 57) return parseByteString(data, i)[1];
	throw new Error(`Invalid bencode at index ${i}`);
}

// raw bytes of the 'info' value (BEP 3: info_hash must hash these exact bytes)
export function extractInfoBytes(data: Uint8Array): Uint8Array {
	if (data[0] !== 0x64) throw new Error("Torrent file is not a bencode dict");
	let i = 1;
	while (data[i] !== 0x65) {
		const [key, afterKey] = parseString(data, i);
		if (key === "info") {
			const end = skipValue(data, afterKey);
			return data.slice(afterKey, end);
		}
		i = skipValue(data, afterKey);
	}
	throw new Error("No 'info' key found in torrent file");
}

export function encode(value: BencodeValue): Uint8Array {
	if (typeof value === "number") {
		if (!Number.isInteger(value)) throw new Error("Non-integer numbers cannot be encoded");
		return bytesOf(`i${value}e`);
	}
	if (typeof value === "string") {
		const bytes = bytesOf(value);
		return concat([bytesOf(String(bytes.length)), bytesOf(":"), bytes]);
	}
	if (value instanceof Uint8Array) {
		return concat([bytesOf(String(value.length)), bytesOf(":"), value]);
	}
	if (Array.isArray(value)) {
		const parts = [bytesOf("l")];
		for (const item of value) parts.push(encode(item));
		parts.push(bytesOf("e"));
		return concat(parts);
	}
	if (value !== null && typeof value === "object") {
		const parts = [bytesOf("d")];
		for (const key of Object.keys(value).sort()) {
			const val = value[key];
			if (val === undefined) continue;
			parts.push(encode(key));
			parts.push(encode(val));
		}
		parts.push(bytesOf("e"));
		return concat(parts);
	}
	throw new Error(`Unsupported type: ${typeof value}`);
}

function bytesOf(text: string): Uint8Array {
	return encoder.encode(text);
}

function concat(arrays: Uint8Array[]): Uint8Array {
	const total = arrays.reduce((sum, arr) => sum + arr.length, 0);
	const result = new Uint8Array(total);
	let offset = 0;
	for (const arr of arrays) {
		result.set(arr, offset);
		offset += arr.length;
	}
	return result;
}
