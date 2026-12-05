from PIL import Image

from product_match.crop import crop_product, select_boxes


def boxes_detector(boxes, scores):
    calls = []

    def detect(image, query):
        calls.append(query)
        return boxes, scores

    detect.calls = calls
    return detect


def test_select_boxes_keeps_at_most_three_scoring_at_least_half_the_top():
    boxes = [[0, 0, 10, 10], [20, 20, 30, 30], [40, 40, 50, 50], [60, 60, 70, 70], [80, 0, 90, 9]]
    scores = [0.50, 0.40, 0.30, 0.26, 0.24]
    kept = select_boxes(boxes, scores, width=100, height=100, min_score=0.1)
    assert [round(s, 2) for _, s in kept] == [0.50, 0.40, 0.30]


def test_select_boxes_drops_lower_scoring_overlapping_boxes():
    boxes = [[0, 0, 50, 50], [2, 2, 52, 52], [60, 60, 90, 90]]
    kept = select_boxes(boxes, [0.5, 0.45, 0.4], width=100, height=100, min_score=0.1)
    assert [round(s, 2) for _, s in kept] == [0.5, 0.4]


def test_select_boxes_pads_five_percent_and_clamps_to_the_image():
    kept = select_boxes(
        [[10, 20, 110, 70], [0, 0, 40, 40]], [0.5, 0.5], width=100, height=100, min_score=0.1
    )
    assert kept[0][0] == (5.0, 17.5, 100.0, 72.5)
    assert kept[1][0] == (0.0, 0.0, 42.0, 42.0)


def test_select_boxes_returns_nothing_when_the_top_score_is_under_the_floor():
    # Phase 1's Deli banner: best box 0.038, which happened to be right; the floor refuses it.
    assert select_boxes([[0, 0, 10, 10]], [0.038], width=100, height=100, min_score=0.1) == []


def test_select_boxes_returns_nothing_without_boxes():
    assert select_boxes([], [], width=100, height=100, min_score=0.1) == []


def test_crop_product_crops_the_kept_boxes_with_the_category_query():
    image = Image.new("RGB", (200, 100), "white")
    detect = boxes_detector([[0, 0, 100, 50], [120, 10, 180, 90]], [0.4, 0.3])
    result = crop_product(image, "a handheld fan", detect, min_score=0.1)
    assert detect.calls == ["a handheld fan"]
    assert not result.fallback
    assert [im.size for im in result.images] == [(105, 53), (66, 88)]
    assert result.top_score == 0.4


def test_crop_product_falls_back_to_the_original_under_the_floor():
    image = Image.new("RGB", (200, 100), "white")
    result = crop_product(
        image, "a vacuum", boxes_detector([[0, 0, 100, 50]], [0.05]), min_score=0.1
    )
    assert result.fallback
    assert result.images == [image]
    assert result.top_score == 0.05


def test_crop_product_falls_back_to_the_original_without_boxes():
    image = Image.new("RGB", (200, 100), "white")
    result = crop_product(image, "a vacuum", boxes_detector([], []), min_score=0.1)
    assert result.fallback
    assert result.images == [image]
    assert result.top_score is None


def test_a_box_in_the_padding_below_the_image_is_dropped_not_inverted():
    # OWLv2 sees a square: a 200x100 image has 100 px of padding underneath, and threshold-0
    # boxes can land there. Clamped, such a box would be upside down and crash the crop.
    kept = select_boxes([[20, 150, 60, 190]], [0.5], width=200, height=100, min_score=0.1)
    assert kept == []


def test_a_box_cut_to_a_sliver_by_the_edge_is_dropped():
    kept = select_boxes([[10, 99.9, 60, 110]], [0.5], width=200, height=100, min_score=0.1)
    assert kept == []


def test_crop_product_falls_back_when_every_box_lies_in_the_padding():
    image = Image.new("RGB", (200, 100), "white")
    result = crop_product(
        image, "a fan", boxes_detector([[20, 150, 60, 190]], [0.5]), min_score=0.1
    )
    assert result.fallback
    assert result.images == [image]
