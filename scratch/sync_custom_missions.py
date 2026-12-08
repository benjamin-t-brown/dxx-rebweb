#!/usr/bin/env python3
"""Build the git-ignored custom mission catalog at ./data/missions.

The catalog merges the community multiplayer maps from the user's Descent
archives with the maps of a local D2 installation:

  <descent>\\d1x-rebirth-win.zip   d1x-rebirth-win/missions/          -> default
  <descent>\\d2x-rebirth-win.zip   d2x-rebirth-win/missions/          -> default
  <descent>\\d2x-rebirth.7z        d2x-rebirth/missions/              -> default
                                   d2x-rebirth/ALLMISSIONS/           -> allmissions
                                   d2x-rebirth/rangermissions/        -> ranger
  <d2-install>\\missions                                              -> default

Each pack is written to data/missions/<pack>/.  dxx-gateway scans the tree
recursively and tags every mission with its folder name; dxx-dedicated mounts
the tree with -add-missions-dir and recurses into the same folders.

Base retail data (DESCENT.HOG, DESCENT2.HOG, the PIGs, and the built-in D2
campaign/Vertigo files) is never copied: the catalog is community missions
only.  Mission file names are matched case-insensitively and stored
lower-case, which keeps the catalog usable on a case-sensitive Docker host.
When two games ship the same mission slug (for example D1 and D2 MEGADETH),
the later one is renamed to <slug>_<game> so both remain loadable.

Usage:
  python scratch/sync_custom_missions.py
  python scratch/sync_custom_missions.py --dry-run
  python scratch/sync_custom_missions.py --dest D:\\dxx\\missions
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import shutil
import sys
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")

DEFAULT_ARCHIVES = Path(r"G:\My Drive\games\descent")
DEFAULT_D2_INSTALL = Path(r"C:\Games\d2x-rebirth")
DEFAULT_DEST = ROOT / "data" / "missions"

# Mission or level files a catalog entry may consist of.
MISSION_EXTENSIONS = {".msn", ".mn2", ".hog", ".rdl", ".rl2", ".sdl", ".sl2"}

# Files that belong to the retail game data rather than to a mission pack.
BASE_RETAIL_NAMES = {
    "descent.hog", "descent.pig", "descent.msn",
    "descent2.hog", "descent2.ham", "descent2.mn2", "descent2.s11", "descent2.s22",
    "d2demo.hog", "d2demo.ham", "d2demo.pig", "d2demo.mn2",
    "d2x.hog", "d2x.mn2",
    "groupa.pig", "water.pig", "fire.pig", "ice.pig", "alien1.pig", "alien2.pig",
}

# Built-in campaign slugs the engine resolves before it scans the mission
# folder; a community mission may not shadow them.
BUILTIN_SLUGS = {"descent", "d2", "d2demo"}


@dataclass
class Source:
    """One folder of mission files and the pack its missions belong to."""

    label: str
    pack: str
    files: dict[str, bytes] = field(default_factory=dict)


@dataclass
class Unit:
    """One mission: its descriptor plus its .hog or loose level files."""

    slug: str
    game: str
    pack: str
    source: str
    files: dict[str, bytes] = field(default_factory=dict)

    def digest(self) -> str:
        h = hashlib.sha256()
        for name in sorted(self.files):
            h.update(name.encode("utf-8"))
            h.update(b"\0")
            h.update(hashlib.sha256(self.files[name]).digest())
        return h.hexdigest()


def read_zip_missions(path: Path, prefix: str) -> dict[str, bytes]:
    """Return the mission files under prefix (relative to the archive root)."""
    files: dict[str, bytes] = {}
    with zipfile.ZipFile(path) as z:
        for info in z.infolist():
            if info.is_dir():
                continue
            name = info.filename.replace("\\", "/")
            if not name.startswith(prefix):
                continue
            rel = name[len(prefix):]
            if "/" in rel or not rel:
                continue
            if Path(rel).suffix.lower() not in MISSION_EXTENSIONS:
                continue
            files[rel.lower()] = z.read(info)
    return files


def read_7z_missions(path: Path) -> dict[str, dict[str, bytes]]:
    """Return {folder: files} for the missions, ALLMISSIONS and rangermissions folders."""
    try:
        import py7zr
    except ImportError:  # pragma: no cover - the helper reports a clear error
        raise SystemExit("py7zr is required to read d2x-rebirth.7z (pip install py7zr)")
    import tempfile

    prefixes = ("d2x-rebirth/missions/", "d2x-rebirth/ALLMISSIONS/", "d2x-rebirth/rangermissions/")
    wanted = {prefix: {} for prefix in prefixes}
    with py7zr.SevenZipFile(path, mode="r") as z:
        targets = []
        for name in z.getnames():
            name = name.replace("\\", "/")
            for prefix in prefixes:
                rel = name[len(prefix):] if name.startswith(prefix) else None
                if rel and "/" not in rel and rel and Path(rel).suffix.lower() in MISSION_EXTENSIONS:
                    targets.append(name)
                    break
        with tempfile.TemporaryDirectory(prefix="dxx-7z-") as tmp:
            z.extract(path=tmp, targets=targets)
            root = Path(tmp)
            for prefix in prefixes:
                bucket = wanted[prefix]
                folder = root / prefix.replace("/", os.sep)
                if not folder.is_dir():
                    continue
                for entry in folder.iterdir():
                    if entry.is_file() and entry.suffix.lower() in MISSION_EXTENSIONS:
                        bucket[entry.name.lower()] = entry.read_bytes()
    return wanted


def read_dir_missions(path: Path) -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    if not path.is_dir():
        return files
    for entry in path.iterdir():
        if not entry.is_file():
            continue
        if entry.suffix.lower() not in MISSION_EXTENSIONS:
            continue
        files[entry.name.lower()] = entry.read_bytes()
    return files


def descriptor_fields(data: bytes) -> tuple[int, list[str]]:
    """Parse num_levels and the level names that follow it, like the engine."""
    try:
        text = data.decode("latin-1")
    except Exception:
        return 0, []
    records = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    levels = 0
    names: list[str] = []
    i = 0
    while i < len(records):
        line = records[i]
        if line.lower().startswith("num_levels"):
            _, _, value = line.partition("=")
            digits = ""
            for ch in value.strip():
                if ch.isdigit():
                    digits += ch
                else:
                    break
            count = int(digits) if digits else 0
            parsed: list[str] = []
            j = i + 1
            while j < len(records) and len(parsed) < count:
                name = records[j].split()[0] if records[j].split() else ""
                if not name or "/" in name or "\\" in name:
                    break
                parsed.append(name)
                j += 1
            levels, names = count, parsed
            i = j
            continue
        i += 1
    return levels, names


def build_units(source: Source) -> list[Unit]:
    """Group one folder's files into mission units, case-insensitively."""
    by_lower = source.files
    units: list[Unit] = []
    for name, data in sorted(by_lower.items()):
        ext = Path(name).suffix.lower()
        if ext not in (".msn", ".mn2"):
            continue
        slug = Path(name).stem.lower()
        # BASE_RETAIL_NAMES holds full file names: the descriptor is a retail
        # file when its extension-qualified name is in that set (for example
        # d2x.mn2 or descent2.mn2).  Comparing the stripped slug here would
        # leak Vertigo's d2x.hog/d2x.mn2 into the custom catalog.
        if not SLUG_RE.match(slug) or name in BASE_RETAIL_NAMES or slug in BUILTIN_SLUGS:
            continue
        game = "d1" if ext == ".msn" else "d2"
        files: dict[str, bytes] = {slug + ext: data}
        hog = by_lower.get(slug + ".hog")
        if hog is not None:
            files[slug + ".hog"] = hog
        else:
            # A loose mission: copy the level files the descriptor names.  They
            # keep the descriptor's spelling because the engine opens that name
            # first and only falls back to a case-insensitive lookup.
            _, level_names = descriptor_fields(data)
            for level in level_names:
                blob = by_lower.get(level.lower())
                if blob is not None:
                    files[level] = blob
        units.append(Unit(slug=slug, game=game, pack=source.pack, source=source.label, files=files))
    return units


def rename_unit(unit: Unit, slug: str) -> Unit:
    """Rename a mission base (descriptor and .hog); loose level names stay."""
    files: dict[str, bytes] = {}
    for name, data in unit.files.items():
        ext = Path(name).suffix.lower()
        if name == unit.slug + ".hog" or name == unit.slug + Path(name).suffix:
            files[slug + ext] = data
        elif Path(name).stem.lower() == unit.slug and ext in (".msn", ".mn2", ".hog"):
            files[slug + ext] = data
        else:
            files[name] = data
    return Unit(slug=slug, game=unit.game, pack=unit.pack, source=unit.source, files=files)


def merge(units: list[Unit]) -> tuple[dict[str, list[Unit]], list[str]]:
    """Merge units across sources, keeping the first copy of an identical slug."""
    packs: dict[str, list[Unit]] = {}
    taken: dict[str, Unit] = {}
    skipped: list[str] = []
    for unit in units:
        slug = unit.slug
        existing = taken.get(slug)
        if existing is not None:
            if existing.digest() == unit.digest():
                continue
            if existing.game == unit.game:
                skipped.append(f"{unit.source}: {slug} duplicates an earlier {existing.source} mission")
                continue
            # The same map name shipped for the other game: qualify it so the
            # engine sees two distinct slugs.
            original_slug = unit.slug
            slug = f"{unit.slug}_{unit.game}"[:32]
            suffix = 2
            while slug in taken:
                tail = f"_{suffix}"
                slug = unit.slug[: 32 - len(tail)] + tail
                suffix += 1
            unit = rename_unit(unit, slug)
            skipped.append(f"{unit.source}: renamed {original_slug} to {slug} to keep both games' missions")
        taken[slug] = unit
        packs.setdefault(unit.pack, []).append(unit)
    return packs, skipped


def main() -> int:
    ap = argparse.ArgumentParser(description="Build ./data/missions from the Descent archives and a D2 install")
    ap.add_argument("--archives", type=Path, default=DEFAULT_ARCHIVES,
                    help=f"Folder holding d1x-rebirth-win.zip, d2x-rebirth-win.zip and d2x-rebirth.7z (default: {DEFAULT_ARCHIVES})")
    ap.add_argument("--d2-install", type=Path, default=DEFAULT_D2_INSTALL,
                    help=f"D2 installation whose missions/ folder is merged (default: {DEFAULT_D2_INSTALL})")
    ap.add_argument("--dest", type=Path, default=DEFAULT_DEST,
                    help=f"Catalog root (default: {DEFAULT_DEST})")
    ap.add_argument("--dry-run", action="store_true", help="Report what would be written")
    args = ap.parse_args()

    sources: list[Source] = []

    def add(label: str, pack: str, files: dict[str, bytes]) -> None:
        if files:
            sources.append(Source(label=label, pack=pack, files=files))
            print(f"  {label}: {len(files)} mission files")
        else:
            print(f"  {label}: not found, skipped")

    print(f"Reading Descent archives from {args.archives}")
    if args.archives.is_dir():
        d1_zip = args.archives / "d1x-rebirth-win.zip"
        d2_zip = args.archives / "d2x-rebirth-win.zip"
        d2_7z = args.archives / "d2x-rebirth.7z"
        if d1_zip.is_file():
            add(d1_zip.name, "default", read_zip_missions(d1_zip, "d1x-rebirth-win/missions/"))
        if d2_zip.is_file():
            add(d2_zip.name, "default", read_zip_missions(d2_zip, "d2x-rebirth-win/missions/"))
        if d2_7z.is_file():
            groups = read_7z_missions(d2_7z)
            add(d2_7z.name + " missions", "default", groups["d2x-rebirth/missions/"])
            add(d2_7z.name + " ALLMISSIONS", "allmissions", groups["d2x-rebirth/ALLMISSIONS/"])
            add(d2_7z.name + " rangermissions", "ranger", groups["d2x-rebirth/rangermissions/"])
    else:
        print(f"  archive folder not found, skipped")
    add(str(args.d2_install / "missions"), "default", read_dir_missions(args.d2_install / "missions"))

    if not sources:
        print("No mission sources found; nothing to do.", file=sys.stderr)
        return 1

    units: list[Unit] = []
    for source in sources:
        found = build_units(source)
        print(f"  {source.label}: {len(found)} missions ({source.pack})")
        units.extend(found)

    packs, notes = merge(units)
    total = sum(len(u.files) for group in packs.values() for u in group)
    for note in notes:
        print("note: " + note)
    print(f"Merged {sum(len(v) for v in packs.values())} missions into {len(packs)} pack(s), {total} files.")

    if args.dry_run:
        for pack, group in sorted(packs.items()):
            print(f"  {pack}: {len(group)} missions")
        return 0

    args.dest.mkdir(parents=True, exist_ok=True)
    # The catalog is generated, so remove stale pack folders before rebuilding.
    for entry in args.dest.iterdir():
        if entry.is_dir():
            shutil.rmtree(entry)
    written = 0
    for pack, group in sorted(packs.items()):
        pack_dir = args.dest / pack
        pack_dir.mkdir(parents=True, exist_ok=True)
        for unit in sorted(group, key=lambda u: u.slug):
            conflict = False
            for name, data in unit.files.items():
                target = pack_dir / name
                if target.exists() and target.read_bytes() != data:
                    print(f"warning: {unit.slug}: level file {name} collides with another mission; skipping this mission", file=sys.stderr)
                    conflict = True
                    break
            if conflict:
                continue
            for name, data in unit.files.items():
                target = pack_dir / name
                if not target.exists():
                    target.write_bytes(data)
                    written += 1
    leaked = sorted(
        str(path.relative_to(args.dest))
        for path in args.dest.rglob("*")
        if path.is_file() and path.name.lower() in BASE_RETAIL_NAMES
    )
    if leaked:
        print("error: retail base files reached the custom mission catalog: " + ", ".join(leaked), file=sys.stderr)
        return 1
    print(f"Wrote {written} files to {args.dest}")
    print("Catalog packs: " + ", ".join(f"{p} ({len(g)})" for p, g in sorted(packs.items())))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
