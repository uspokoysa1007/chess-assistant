#!/usr/bin/env python3
"""
Нарезает объединённые Polyglot-книги (.bin) на две версии:
  - book-desktop.bin (~50 МБ, глубина до 36 полуходов, без редких веток с низким весом)
  - book-mobile.bin  (~1.5-2.5 МБ, глубина до 12 полуходов, основные популярные ветки)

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
DESKTOP_OUT = os.path.join(BOOKS_DIR, "book-desktop.bin")
MOBILE_OUT = os.path.join(BOOKS_DIR, "book-mobile.bin")
EXCLUDED_OUTPUTS = {"book-desktop.bin", "book-mobile.bin"}

ENTRY_STRUCT = struct.Struct(">QHHI")  # key (uint64), move (uint16), weight (uint16), learn (uint32)
PROMO_MAP = {1: chess.KNIGHT, 2: chess.BISHOP, 3: chess.ROOK, 4: chess.QUEEN}


def is_valid_polyglot_raw_move(raw_move: int) -> bool:
    """Проверяет базовую корректность 16-битного хода Polyglot."""
    if raw_move <= 0 or (raw_move & 0x8000) != 0:
        return False
    to_sq = raw_move & 0x3F
    from_sq = (raw_move >> 6) & 0x3F
    promo = (raw_move >> 12) & 0x7
    return from_sq != to_sq and promo <= 4


def is_valid_polyglot_book(path: str) -> tuple[bool, str]:
    """Проверяет, что файл действительно является валидной отсортированной Polyglot-книгой."""
    size = os.path.getsize(path)
    if size < 16 or (size % 16) != 0:
        return False, f"размер {size} байт не кратен 16 (не Polyglot-формат)"

    total = size // 16
    with open(path, "rb") as f:
        data = f.read()

    prev_key = 0
    bad_moves = 0
    for idx, (key, raw_move, _weight, _learn) in enumerate(ENTRY_STRUCT.iter_unpack(data)):
        if idx > 0 and key < prev_key:
            return False, "ключи не отсортированы по возрастанию (не Polyglot-формат)"
        prev_key = key
        if not is_valid_polyglot_raw_move(raw_move):
            bad_moves += 1
            if bad_moves > max(10, total // 100):
                return False, f"слишком много битых ходов ({bad_moves})"

    return True, "ok"


def discover_source_books() -> list[str]:
    """Автоматически находит все исходные .bin книги в scripts/books/ (кроме выходных)."""
    if not os.path.isdir(BOOKS_DIR):
        return []
    sources = []
    for name in sorted(os.listdir(BOOKS_DIR)):
        if name.lower().endswith(".bin") and name not in EXCLUDED_OUTPUTS:
            sources.append(os.path.join(BOOKS_DIR, name))
    return sources


def load_merged_index(source_paths: list[str]) -> dict[int, dict[int, list[int]]]:
    """
    Читает все валидные исходные Polyglot .bin в быстрый словарь в памяти:
    index[key][raw_move] = [total_weight, learn]
    """
    index: dict[int, dict[int, list[int]]] = defaultdict(dict)
    for path in source_paths:
        valid, reason = is_valid_polyglot_book(path)
        if not valid:
            print(f"  [!] Пропуск невалидного файла {os.path.basename(path)}: {reason}", file=sys.stderr)
            continue

        with open(path, "rb") as f:
            data = f.read()
        for key, raw_move, weight, learn in ENTRY_STRUCT.iter_unpack(data):
            if weight <= 0 or not is_valid_polyglot_raw_move(raw_move):
                continue
            pos_dict = index[key]
            if raw_move not in pos_dict:
                pos_dict[raw_move] = [weight, learn]
            else:
                pos_dict[raw_move][0] += weight
    return index


def encode_polyglot_move(board: chess.Board, move: chess.Move) -> int:
    """Кодирует chess.Move в стандартный 16-битный формат Polyglot (включая рокировки e1h1/e1a1/e8h8/e8a8)."""
    from_sq = move.from_square
    to_sq = move.to_square

    if board.is_castling(move):
        rank = chess.square_rank(from_sq)
        if chess.square_file(to_sq) > chess.square_file(from_sq):
            to_sq = chess.square(7, rank)  # O-O -> h1 / h8
        else:
            to_sq = chess.square(0, rank)  # O-O-O -> a1 / a8

    promo = 0
    if move.promotion:
        promo = {chess.KNIGHT: 1, chess.BISHOP: 2, chess.ROOK: 3, chess.QUEEN: 4}.get(move.promotion, 0)

    return (to_sq & 0x3F) | ((from_sq & 0x3F) << 6) | ((promo & 0x7) << 12)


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

            norm_raw = encode_polyglot_move(board, move)
            pair = (key, norm_raw)
            if pair not in entries:
                entries[pair] = (weight, learn, depth + 1)
            else:
                old_w, old_l, old_d = entries[pair]
                entries[pair] = (old_w + weight, old_l or learn, min(old_d, depth + 1))

            if max_entries is not None and len(entries) >= max_entries:
                return entries, visited_keys

            if depth + 1 < max_depth:
                board.push(move)
                next_key = chess.polyglot.zobrist_hash(board)
                if next_key not in visited_keys and next_key in index:
                    visited_keys.add(next_key)
                    queue.append((board.copy(stack=False), next_key, depth + 1))
                board.pop()

    return entries, visited_keys


def append_raw_entries_to_target(
    index: dict[int, dict[int, list[int]]],
    entries: dict,
    target_entries: int,
    min_weight: int = 5,
    skip_keys: set[int] | None = None,
):
    """Добирает самые весомые оставшиеся записи (weight >= min_weight) из индекса до target_entries."""
    if len(entries) >= target_entries:
        return

    extra = []
    for key, pos_dict in index.items():
        if skip_keys and key in skip_keys:
            continue
        for raw_move, (weight, learn) in pos_dict.items():
            if weight >= min_weight and is_valid_polyglot_raw_move(raw_move) and (key, raw_move) not in entries:
                extra.append((key, raw_move, weight, learn))

    extra.sort(key=lambda r: r[2], reverse=True)
    needed = target_entries - len(entries)
    for key, raw_move, weight, learn in extra[:needed]:
        entries[(key, raw_move)] = (weight, learn, 99)


def write_polyglot_book(output_path: str, entries: dict):
    """Нормализует переполненные веса (>65535) по позициям, сортирует по (key ASC, weight DESC) и сохраняет в .bin."""
    max_weight_by_key: dict[int, int] = {}
    for (key, _raw_move), (weight, _learn, _depth) in entries.items():
        if weight > max_weight_by_key.get(key, 0):
            max_weight_by_key[key] = weight

    records = []
    for (key, raw_move), (weight, learn, _depth) in entries.items():
        if not is_valid_polyglot_raw_move(raw_move) or weight <= 0:
            continue
        max_w = max_weight_by_key[key]
        if max_w > 65535:
            norm_w = max(1, min(65535, round(weight * 65535 / max_w)))
        else:
            norm_w = min(65535, weight)
        records.append((key, raw_move, norm_w, learn & 0xFFFFFFFF))
    records.sort(key=lambda r: (r[0], -r[2]))

    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    with open(output_path, "wb") as f:
        for key, raw_move, weight, learn in records:
            f.write(ENTRY_STRUCT.pack(key, raw_move, weight, learn))

    size_bytes = os.path.getsize(output_path)
    return len(records), size_bytes


def main():
    if len(sys.argv) > 1:
        source_paths = [p for p in sys.argv[1:] if os.path.exists(p)]
    else:
        source_paths = discover_source_books()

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

    # 1. Desktop (~50 МБ, глубина до 36 полуходов, без редких веток с низким весом)
    desktop_min_mb = 48.0
    desktop_target_mb = 50.0
    desktop_cap_mb = 50.5
    desktop_min_entries = int((desktop_min_mb * 1024 * 1024) // 16)
    desktop_target_entries = int((desktop_target_mb * 1024 * 1024) // 16)
    desktop_cap_entries = int((desktop_cap_mb * 1024 * 1024) // 16)

    print("Нарезка book-desktop.bin (глубина <= 36, min_weight=5, top_k=6, цель ~50 МБ)...")
    desktop_entries, desktop_visited = collect_bfs_entries(
        index,
        max_depth=36,
        min_weight=5,
        max_moves_per_pos=6,
        max_entries=desktop_cap_entries,
    )
    print(
        f"  -> После BFS (depth <= 36): {len(desktop_entries)} записей, "
        f"{len(desktop_visited)} позиций ({len(desktop_entries) * 16 / (1024 * 1024):.2f} МБ)"
    )

    if len(desktop_entries) < desktop_min_entries:
        print("  -> Добираем самые весомые глубокие записи (weight >= 5) до 50 МБ...")
        append_raw_entries_to_target(index, desktop_entries, desktop_target_entries, min_weight=5, skip_keys=desktop_visited)
        if len(desktop_entries) < desktop_min_entries:
            append_raw_entries_to_target(index, desktop_entries, desktop_target_entries, min_weight=1, skip_keys=desktop_visited)

    d_count, d_bytes = write_polyglot_book(DESKTOP_OUT, desktop_entries)
    print(
        f"  -> {DESKTOP_OUT}: {d_count} записей, {len(desktop_visited)} BFS-позиций, "
        f"{d_bytes / (1024 * 1024):.2f} МБ"
    )

    # 2. Mobile (~1.5-2.5 МБ, глубина до 12 полуходов, основные популярные ветки)
    mobile_min_entries = int((1.5 * 1024 * 1024) // 16)
    mobile_target_entries = int((2.0 * 1024 * 1024) // 16)
    mobile_cap_entries = int((2.45 * 1024 * 1024) // 16)

    print("Нарезка book-mobile.bin (глубина <= 12, цель ~1.5-2.5 МБ)...")
    mobile_entries, mobile_visited = collect_bfs_entries(
        index,
        max_depth=12,
        min_weight=20,
        max_moves_per_pos=5,
        max_entries=None,
    )
    if len(mobile_entries) < mobile_min_entries:
        mobile_entries, mobile_visited = collect_bfs_entries(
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
        f"  -> {MOBILE_OUT}: {m_count} записей, {len(mobile_visited)} BFS-позиций, "
        f"{m_bytes / (1024 * 1024):.2f} МБ"
    )


if __name__ == "__main__":
    main()
