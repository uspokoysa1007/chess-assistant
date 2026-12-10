#!/usr/bin/env python3
"""
Нарезает одну или несколько исходных Polyglot-книг (.bin) на две версии:
  - book-desktop.bin (~15-25 МБ, глубина до 20-24 полуходов + добор популярных позиций)
  - book-mobile.bin  (~1.5-2.5 МБ, глубина до 10-12 полуходов, основные популярные ветки)

Использование:
  python scripts/prepare-books.py [путь_к_книге1.bin путь_к_книге2.bin ...]
"""

import os
import sys
import struct
from collections import deque, defaultdict
import chess
import chess.polyglot

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
BOOKS_DIR = os.path.join(SCRIPT_DIR, "books")
DEFAULT_SOURCES = [
    os.path.join(BOOKS_DIR, "codekiddy.bin"),
    os.path.join(BOOKS_DIR, "komodo.bin"),
    os.path.join(BOOKS_DIR, "DCbook_large.bin"),
]
DESKTOP_OUT = os.path.join(BOOKS_DIR, "book-desktop.bin")
MOBILE_OUT = os.path.join(BOOKS_DIR, "book-mobile.bin")

ENTRY_STRUCT = struct.Struct(">QHHI")  # key (uint64), move (uint16), weight (uint16), learn (uint32)
PROMO_MAP = {1: chess.KNIGHT, 2: chess.BISHOP, 3: chess.ROOK, 4: chess.QUEEN}


def load_merged_index(source_paths: list[str]) -> dict[int, dict[int, list[int]]]:
    """
    Читает все исходные .bin в быстрый словарь в памяти:
    index[key][raw_move] = [total_weight, learn]
    """
    index: dict[int, dict[int, list[int]]] = defaultdict(dict)
    for path in source_paths:
        with open(path, "rb") as f:
            data = f.read()
        limit = len(data) - (len(data) % 16)
        for key, raw_move, weight, learn in ENTRY_STRUCT.iter_unpack(data[:limit]):
            if weight <= 0:
                continue
            pos_dict = index[key]
            if raw_move not in pos_dict:
                pos_dict[raw_move] = [weight, learn]
            else:
                pos_dict[raw_move][0] = min(65535, pos_dict[raw_move][0] + weight)
    return index


def decode_polyglot_move_to_chess(board: chess.Board, raw_move: int) -> chess.Move:
    """Преобразует 16-битный Polyglot-ход в chess.Move (нормализуя рокировку)."""
    to_sq = raw_move & 0x3F
    from_sq = (raw_move >> 6) & 0x3F
    promo_idx = (raw_move >> 12) & 0x7
    promotion = PROMO_MAP.get(promo_idx)

    # Нормализация Polyglot-рокировки (e1h1 -> e1g1 и т.д.)
    piece = board.piece_at(from_sq)
    if piece and piece.piece_type == chess.KING:
        if from_sq == chess.E1 and to_sq == chess.H1:
            to_sq = chess.G1
        elif from_sq == chess.E1 and to_sq == chess.A1:
            to_sq = chess.C1
        elif from_sq == chess.E8 and to_sq == chess.H8:
            to_sq = chess.G8
        elif from_sq == chess.E8 and to_sq == chess.A8:
            to_sq = chess.C8

    return chess.Move(from_sq, to_sq, promotion=promotion)


def collect_bfs_entries(
    index: dict[int, dict[int, list[int]]],
    max_depth: int,
    min_weight: int = 1,
    max_moves_per_pos: int | None = None,
    max_entries: int | None = None,
):
    """
    Обходит объединённый индекс в ширину (BFS) начиная с начальной позиции.
    Возвращает словарь {(key, raw_move): (weight, learn, depth)} и число уникальных позиций.
    """
    start_board = chess.Board()
    start_key = chess.polyglot.zobrist_hash(start_board)

    visited_keys = {start_key}
    queue = deque([(start_board, start_key, 0)])
    entries = {}  # (key, raw_move) -> (weight, learn, depth)

    while queue:
        board, key, depth = queue.popleft()
        if depth >= max_depth:
            continue

        pos_dict = index.get(key)
        if not pos_dict:
            continue

        sorted_moves = sorted(pos_dict.items(), key=lambda kv: kv[1][0], reverse=True)
        if max_moves_per_pos is not None:
            sorted_moves = sorted_moves[:max_moves_per_pos]

        for raw_move, (weight, learn) in sorted_moves:
            if weight < min_weight:
                continue

            move = decode_polyglot_move_to_chess(board, raw_move)
            if not board.is_legal(move):
                continue

            pair = (key, raw_move)
            if pair not in entries or weight > entries[pair][0]:
                entries[pair] = (weight, learn, depth + 1)

            if max_entries is not None and len(entries) >= max_entries:
                return entries, len(visited_keys)

            if depth + 1 < max_depth:
                board.push(move)
                next_key = chess.polyglot.zobrist_hash(board)
                if next_key not in visited_keys and next_key in index:
                    visited_keys.add(next_key)
                    queue.append((board.copy(stack=False), next_key, depth + 1))
                board.pop()

    return entries, len(visited_keys)


def append_raw_entries_to_target(
    index: dict[int, dict[int, list[int]]],
    entries: dict,
    target_entries: int,
):
    """Добирает самые весомые оставшиеся записи из индекса до target_entries."""
    if len(entries) >= target_entries:
        return

    extra = []
    for key, pos_dict in index.items():
        for raw_move, (weight, learn) in pos_dict.items():
            if (key, raw_move) not in entries:
                extra.append((key, raw_move, weight, learn))

    extra.sort(key=lambda r: r[2], reverse=True)
    needed = target_entries - len(entries)
    for key, raw_move, weight, learn in extra[:needed]:
        entries[(key, raw_move)] = (weight, learn, 99)


def write_polyglot_book(output_path: str, entries: dict):
    """Сортирует записи по (key ASC, weight DESC) и сохраняет в .bin."""
    records = [
        (key, raw_move, weight, learn)
        for (key, raw_move), (weight, learn, _) in entries.items()
    ]
    records.sort(key=lambda r: (r[0], -r[2]))

    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    with open(output_path, "wb") as f:
        for key, raw_move, weight, learn in records:
            f.write(ENTRY_STRUCT.pack(key, raw_move, weight, learn))

    size_bytes = os.path.getsize(output_path)
    return len(records), size_bytes


def main():
    if len(sys.argv) > 1:
        source_paths = sys.argv[1:]
    else:
        source_paths = [p for p in DEFAULT_SOURCES if os.path.exists(p)]

    source_paths = [p for p in source_paths if os.path.exists(p)]
    if not source_paths:
        print("Ошибка: не найдены исходные файлы Polyglot-книг (.bin).", file=sys.stderr)
        sys.exit(1)

    total_src_mb = sum(os.path.getsize(p) for p in source_paths) / (1024 * 1024)
    print(f"Исходные книги ({len(source_paths)} шт., {total_src_mb:.2f} МБ):")
    for p in source_paths:
        print(f"  - {p} ({os.path.getsize(p) / (1024 * 1024):.2f} МБ)")

    print("Загрузка и объединение индекса в память...")
    index = load_merged_index(source_paths)
    print(f"  -> Уникальных позиций в объединённом индексе: {len(index)}")

    # 1. Desktop (~15-25 МБ, глубина до 24 полуходов + добор популярных позиций)
    desktop_target_mb = 20.0
    desktop_max_mb = 24.5
    desktop_target_entries = int((desktop_target_mb * 1024 * 1024) // 16)
    desktop_cap_entries = int((desktop_max_mb * 1024 * 1024) // 16)

    print("Нарезка book-desktop.bin (глубина <= 24, цель ~15-25 МБ)...")
    desktop_entries, desktop_pos = collect_bfs_entries(
        index,
        max_depth=24,
        min_weight=1,
        max_moves_per_pos=None,
        max_entries=desktop_cap_entries,
    )
    if len(desktop_entries) < desktop_target_entries:
        append_raw_entries_to_target(index, desktop_entries, desktop_target_entries)

    d_count, d_bytes = write_polyglot_book(DESKTOP_OUT, desktop_entries)
    print(
        f"  -> {DESKTOP_OUT}: {d_count} записей, {desktop_pos} BFS-позиций, "
        f"{d_bytes / (1024 * 1024):.2f} МБ"
    )

    # 2. Mobile (~1.5-2.5 МБ, глубина до 12 полуходов, популярные ветки с высоким весом)
    mobile_min_entries = int((1.5 * 1024 * 1024) // 16)
    mobile_target_entries = int((2.0 * 1024 * 1024) // 16)
    mobile_cap_entries = int((2.45 * 1024 * 1024) // 16)

    print("Нарезка book-mobile.bin (глубина <= 12, цель ~1.5-2.5 МБ)...")
    mobile_entries, mobile_pos = collect_bfs_entries(
        index,
        max_depth=12,
        min_weight=20,
        max_moves_per_pos=5,
        max_entries=None,
    )
    if len(mobile_entries) < mobile_min_entries:
        mobile_entries, mobile_pos = collect_bfs_entries(
            index,
            max_depth=12,
            min_weight=1,
            max_moves_per_pos=None,
            max_entries=None,
        )

    if len(mobile_entries) > mobile_cap_entries:
        ranked = sorted(
            mobile_entries.items(),
            key=lambda kv: (kv[1][2], -kv[1][0]),
        )
        mobile_entries = dict(ranked[:mobile_target_entries])

    m_count, m_bytes = write_polyglot_book(MOBILE_OUT, mobile_entries)
    print(
        f"  -> {MOBILE_OUT}: {m_count} записей, {mobile_pos} BFS-позиций, "
        f"{m_bytes / (1024 * 1024):.2f} МБ"
    )


if __name__ == "__main__":
    main()
