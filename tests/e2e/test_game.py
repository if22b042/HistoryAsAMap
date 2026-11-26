"""The game: one round of the daily game and one of practice mode."""

import re

from playwright.sync_api import Page, expect

from haam.data.country_founded import place_phrase
from tests.e2e import seed_data


def play_round(page: Page):
    expect(page.locator("#game-round")).to_be_visible()
    expect(page.locator("#round-title")).not_to_be_empty()
    confirm = page.locator("#guess-btn")
    expect(confirm).to_be_disabled()

    game_map = page.locator("#game-map")
    box = game_map.bounding_box()
    game_map.click(position={"x": box["width"] / 2, "y": box["height"] / 2})
    expect(confirm).to_be_enabled()
    confirm.click()

    result = page.locator("#round-result")
    expect(result).to_be_visible()
    expect(page.locator("#result-points")).to_have_text(re.compile(r"^\d{1,3}(,\d{3})?$"))
    expect(page.locator("#result-distance")).to_contain_text("km")
    expect(page.locator("#game-progress li.done")).to_have_count(1)


def test_daily_round(page: Page, live_server):
    page.goto("/game")
    expect(page.locator("#game-meta")).to_contain_text("Today")
    expect(page.locator("#mode-daily")).to_have_class(re.compile(r"\bactive\b"))
    play_round(page)

    # Progress is kept in localStorage: a reload shows the round as played.
    page.reload()
    expect(page.locator("#game-progress li.done")).to_have_count(1)
    expect(page.locator("#round-num")).to_have_text("Event 2 of 5")


def test_practice_round(page: Page, live_server):
    page.goto("/game?mode=practice")
    expect(page.locator("#game-meta")).to_contain_text("Practice")
    expect(page.locator("#practice-filters")).to_be_visible()
    play_round(page)
    page.locator("#next-btn").click()
    expect(page.locator("#round-result")).to_be_hidden()
    expect(page.locator("#guess-btn")).to_be_disabled()


def test_description_comes_with_the_first_hint(page: Page, live_server):
    page.goto("/game?mode=practice")
    expect(page.locator("#round-title")).not_to_be_empty()
    expect(page.locator("#hint-text")).to_be_hidden()
    page.locator("#hint-btn").click()
    expect(page.locator("#hint-text")).to_contain_text("took place")  # the seeded summary
    expect(page.locator("#hint-label")).to_have_text("Second hint: the country")
    page.locator("#hint-btn").click()
    expect(page.locator("#hint-text")).to_contain_text("Second hint: it happened in ")


def test_result_says_where_it_took_place(page: Page, live_server):
    page.goto("/game?mode=practice")
    expect(page.locator("#round-title")).not_to_be_empty()
    title = page.locator("#round-title").inner_text()
    year = next(row[1] for row in seed_data.EVENTS if row[0] == title)
    play_round(page)
    phrase = place_phrase(seed_data.COUNTRIES[title], year)
    expect(page.locator("#result-answer")).to_have_text(f"{title} took place {phrase}.")


def finish_pairs_set(page: Page):
    for i in range(len(page.locator("#game-progress li").all())):
        page.locator("#pairs-a").click()
        page.locator("#pairs-next").click()
    expect(page.locator("#pairs-summary")).to_be_visible()


def test_pairs_records_are_kept_on_this_device(page: Page, live_server):
    page.goto("/game?mode=pairs")
    finish_pairs_set(page)
    expect(page.locator("#pairs-records")).to_contain_text("1 set played")
    expect(page.locator("#pairs-records")).to_contain_text("longest run")

    # A reload starts a new set: the finished one is not counted twice.
    page.reload()
    expect(page.locator("#pairs-cards")).to_be_visible()
    stored = page.evaluate("JSON.parse(localStorage.getItem('haam-pairs-v1'))")
    assert stored["sets"] == 1

    finish_pairs_set(page)
    expect(page.locator("#pairs-records")).to_contain_text("2 sets played")
