"""The matching behind every artifact picker (services/findany.py)."""

from backend.services.findany import score


def test_as_typed_and_type_ahead():
    assert score("curriculum", "Adaptive curriculum learning") >= 100
    assert score("adap cur", "Adaptive curriculum learning") >= 80
    assert score("cur adap", "Adaptive curriculum learning") < 80  # out of order is not type-ahead


def test_pinyin_full_initials_mixed_and_gapped():
    for q in ("jiegouhuabiancheng", "jghbc", "jiegouhuabc", "jie", "jiegou bc"):
        assert score(q, "结构化编程") >= 70, q
    assert score("zm", "结构化编程") == 0


def test_chinese_characters_still_match_directly():
    assert score("结构化", "结构化证明") >= 100


def test_fuzzy_tight_letters_and_typos():
    assert score("fnt", "FooNet") > 40
    assert score("curiculum", "adaptive curriculum") > 30
    # letters scattered across a passage are not a match
    assert score("gpa", "generating questions to probe the abilities of a model") == 0


def test_no_query_no_match():
    assert score("", "anything") == 0
    assert score("x", "") == 0
