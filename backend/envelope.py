"""Public framing for single files (v1) and independently encrypted bundle members (v2)."""

from struct import Struct

ENVELOPE_VERSION = 1
MAGIC = b"VDP\x01"
HEADER = Struct(">4sQ8s")
CHUNK_BYTES = 5_000_000
GCM_TAG_BYTES = 16
MANIFEST_BYTES = 4096
METADATA_PART_BYTES = HEADER.size + MANIFEST_BYTES + GCM_TAG_BYTES


def chunk_count(file_size: int) -> int:
    return max(1, (file_size + CHUNK_BYTES - 1) // CHUNK_BYTES)


def envelope_size(file_size: int) -> int:
    return METADATA_PART_BYTES + file_size + chunk_count(file_size) * GCM_TAG_BYTES


def part_size(file_size: int, part_index: int) -> int:
    if part_index == 0:
        return METADATA_PART_BYTES
    return min(CHUNK_BYTES, file_size - (part_index - 1) * CHUNK_BYTES) + GCM_TAG_BYTES


def part_key(file_id: str, part_index: int) -> str:
    return f"{file_id}.{part_index}"


def read_file_size(header: bytes) -> int:
    magic, file_size, _iv_prefix = HEADER.unpack_from(header)
    if magic != MAGIC:
        raise ValueError("Unsupported envelope format.")
    return file_size


# V2 uses one fixed-size authenticated manifest, then each member's own
# independently tagged chunks. Sizes in the public layout include GCM tags.
BUNDLE_VERSION = 2
BUNDLE_MANIFEST_BYTES = 512 * 1024 + GCM_TAG_BYTES
FULL_RECORD = CHUNK_BYTES + GCM_TAG_BYTES


def member_chunks(cipher_bytes: int) -> int:
    return (cipher_bytes + FULL_RECORD - 1) // FULL_RECORD


def member_size(cipher_bytes: int) -> int:
    count = member_chunks(cipher_bytes)
    size = cipher_bytes - count * GCM_TAG_BYTES
    if size < 0 or chunk_count(size) != count:
        raise ValueError("Invalid encrypted member length.")
    return size


def bundle_parts(layout: list[dict]):
    """Map a member's local chunk numbers to the existing flat upload cursor."""
    first = 1
    for item in layout:
        count = member_chunks(item["bytes"])
        yield item, first, count
        first += count


def bundle_part_size(layout: list[dict], index: int) -> int:
    if index == 0:
        return BUNDLE_MANIFEST_BYTES
    for item, first, count in bundle_parts(layout):
        if first <= index < first + count:
            return min(FULL_RECORD, item["bytes"] - (index - first) * FULL_RECORD)
    raise ValueError("Invalid bundle part.")


def approximate_file_bytes(stored_bytes: int, version: int) -> int:
    """Stored ciphertext minus fixed framing; GCM tags add at most 16 bytes per 5 MB."""
    framing = BUNDLE_MANIFEST_BYTES if version == BUNDLE_VERSION else METADATA_PART_BYTES
    return max(0, stored_bytes - framing)
