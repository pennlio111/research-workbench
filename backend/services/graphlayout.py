"""Deterministic layered layout for the lineage forest and trajectory tree.

A force simulation gives a different picture every time you open it, which is
exactly wrong for a map you are trying to build a mental model of. This is a
small Sugiyama-style layout instead: longest-path layering, then barycentre
sweeps to reduce crossings. Same graph in, same picture out.
"""

from __future__ import annotations

import math
from collections import defaultdict
from typing import Any, Iterable


def _break_cycles(node_ids: list[str], edges: list[tuple[str, str]]) -> tuple[list[tuple[str, str]], list[tuple[str, str]]]:
    """Split edges into a DAG plus the back edges removed to get there."""
    out_adj: dict[str, list[str]] = defaultdict(list)
    for s, d in edges:
        out_adj[s].append(d)

    WHITE, GREY, BLACK = 0, 1, 2
    color = {n: WHITE for n in node_ids}
    back: set[tuple[str, str]] = set()

    for root in node_ids:
        if color[root] != WHITE:
            continue
        stack: list[tuple[str, Iterable[str]]] = [(root, iter(out_adj[root]))]
        color[root] = GREY
        while stack:
            node, it = stack[-1]
            advanced = False
            for nxt in it:
                if nxt not in color:
                    continue
                if color[nxt] == GREY:
                    back.add((node, nxt))
                elif color[nxt] == WHITE:
                    color[nxt] = GREY
                    stack.append((nxt, iter(out_adj[nxt])))
                    advanced = True
                    break
            if not advanced:
                color[node] = BLACK
                stack.pop()

    forward = [e for e in edges if e not in back]
    return forward, sorted(back)


def _layers(node_ids: list[str], edges: list[tuple[str, str]]) -> dict[str, int]:
    """Longest path from any source. Depth is the real quantity of interest:
    how many advances deep in the literature a paper sits."""
    preds: dict[str, list[str]] = defaultdict(list)
    succs: dict[str, list[str]] = defaultdict(list)
    indeg: dict[str, int] = {n: 0 for n in node_ids}
    for s, d in edges:
        preds[d].append(s)
        succs[s].append(d)
        indeg[d] += 1

    layer = {n: 0 for n in node_ids}
    queue = [n for n in node_ids if indeg[n] == 0]
    seen = 0
    while queue:
        n = queue.pop(0)
        seen += 1
        for m in succs[n]:
            layer[m] = max(layer[m], layer[n] + 1)
            indeg[m] -= 1
            if indeg[m] == 0:
                queue.append(m)
    if seen < len(node_ids):  # defensive: residual cycle, place leftovers by pred depth
        for n in node_ids:
            if indeg.get(n, 0) > 0:
                layer[n] = max((layer[p] + 1 for p in preds[n] if p in layer), default=0)
    return layer


def _order(layer_of: dict[str, int], edges: list[tuple[str, str]], passes: int = 6) -> dict[str, int]:
    by_layer: dict[int, list[str]] = defaultdict(list)
    for n, l in sorted(layer_of.items(), key=lambda kv: (kv[1], kv[0])):
        by_layer[l].append(n)

    preds: dict[str, list[str]] = defaultdict(list)
    succs: dict[str, list[str]] = defaultdict(list)
    for s, d in edges:
        preds[d].append(s)
        succs[s].append(d)

    pos = {n: i for l in by_layer for i, n in enumerate(by_layer[l])}
    layers_sorted = sorted(by_layer)

    def sweep(order_layers, neighbours):
        for l in order_layers:
            nodes = by_layer[l]
            keyed = []
            for n in nodes:
                nb = [pos[x] for x in neighbours[n] if x in pos]
                keyed.append((sum(nb) / len(nb) if nb else pos[n], pos[n], n))
            keyed.sort()
            by_layer[l] = [n for _, _, n in keyed]
            for i, n in enumerate(by_layer[l]):
                pos[n] = i

    for _ in range(passes):
        sweep(layers_sorted[1:], preds)
        sweep(list(reversed(layers_sorted[:-1])), succs)
    return pos


def layout(nodes: list[dict[str, Any]], edges: list[dict[str, Any]],
           *, x_gap: float = 260.0, y_gap: float = 86.0,
           wrap: int | None = None) -> dict[str, Any]:
    """Lay out a DAG left-to-right by advance depth.

    Nodes need an `id`; edges need `src` and `dst`. Everything else on the dicts
    is passed through untouched.

    A layer wider than `wrap` is folded into several columns rather than drawn
    as one run. Without this, a library where few references resolved — which
    is the normal case for a project-scoped map — puts every unattached paper
    on layer 0 and draws a strip forty cards long: fit that on screen and each
    card is a smear a centimetre wide. Folding keeps the picture roughly square
    and every title at a size you can read. Depth still owns the axis; a deep
    layer simply occupies more than one column of it, which each node reports
    as its `slot`.
    """
    ids = [n["id"] for n in nodes]
    known = set(ids)
    pairs = [(e["src"], e["dst"]) for e in edges if e.get("src") in known and e.get("dst") in known]
    pairs = list(dict.fromkeys(pairs))  # dedupe, keep order

    forward, back = _break_cycles(ids, pairs)
    layer_of = _layers(ids, forward)
    pos = _order(layer_of, forward)

    by_layer: dict[int, list[str]] = defaultdict(list)
    for n in ids:
        by_layer[layer_of[n]].append(n)
    for l in by_layer:
        by_layer[l].sort(key=lambda n: pos[n])

    # Fold each over-wide layer into columns of at most `wrap`, and hand every
    # node the column it ended up in. Layers are walked in order so the columns
    # of layer 2 always sit past every column of layer 1.
    if wrap is None:
        wrap = max(6, math.ceil(math.sqrt(len(ids) or 1)))
    slot_of: dict[str, int] = {}
    row_of: dict[str, int] = {}
    col_rows: dict[str, int] = {}
    layer_span: dict[int, tuple[int, int]] = {}
    next_slot = 0
    for l in sorted(by_layer):
        members = by_layer[l]
        cols = max(1, math.ceil(len(members) / wrap))
        per = math.ceil(len(members) / cols)
        for i, nid in enumerate(members):
            slot_of[nid] = next_slot + i // per
            row_of[nid] = i % per
            # Nodes in the last, possibly short, column centre on their own count.
            col_rows[nid] = min(per, len(members) - (i // per) * per)
        layer_span[l] = (next_slot, cols)
        next_slot += cols

    max_rows = max((col_rows[n] for n in ids), default=1)
    placed = []
    for n in nodes:
        nid = n["id"]
        l = layer_of[nid]
        row = row_of[nid]
        # Centre each column vertically so short columns do not hug the top.
        y = (row - (col_rows[nid] - 1) / 2.0) * y_gap + (max_rows - 1) / 2.0 * y_gap
        placed.append({**n, "layer": l, "row": row, "slot": slot_of[nid],
                       "x": slot_of[nid] * x_gap, "y": y})

    back_set = set(back)
    out_edges = []
    for e in edges:
        pair = (e.get("src"), e.get("dst"))
        out_edges.append({**e, "back": pair in back_set,
                          "external": pair[0] not in known or pair[1] not in known})
    return {
        "nodes": placed,
        "edges": out_edges,
        "layers": [{"layer": l, "count": len(by_layer[l]),
                    "slot": layer_span[l][0], "slots": layer_span[l][1]}
                   for l in sorted(by_layer)],
        "depth": (max(by_layer) + 1) if by_layer else 0,
        "width": max_rows,
        "cycles_broken": len(back),
        "size": {"w": next_slot * x_gap, "h": max_rows * y_gap},
    }
