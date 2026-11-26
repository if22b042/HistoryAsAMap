"""``place_phrase``: "took place in modern-day X" only before the present-day country existed."""

from haam.data.country_founded import FOUNDED, place_phrase


def test_before_the_country_existed_says_modern_day():
    assert place_phrase("Algeria", -46) == "in modern-day Algeria"  # Battle of Hippo Regius
    assert place_phrase("United States", 1700) == "in the modern-day United States"
    assert place_phrase("People's Republic of China", -500) == "in modern-day China"


def test_from_the_founding_year_on_it_is_the_country():
    assert place_phrase("Algeria", 1962) == "in Algeria"
    assert place_phrase("United States", 1863) == "in the United States"
    assert place_phrase("People's Republic of China", 1900) == "in China"


def test_historical_states_are_used_as_they_are():
    assert place_phrase("Fatimid Caliphate", 1000) == "in the Fatimid Caliphate"
    assert place_phrase("Kingdom of Naples", 1500) == "in the Kingdom of Naples"
    assert place_phrase("Nazi Germany", 1940) == "in Nazi Germany"
    assert place_phrase("Ancient Carthage", -300) == "in Ancient Carthage"


def test_no_country_or_no_year():
    assert place_phrase(None, 1000) is None
    assert place_phrase("", 1000) is None
    assert place_phrase("Algeria", None) == "in Algeria"


def test_years_are_plausible():
    assert all(-3200 <= year <= 2026 for year in FOUNDED.values())


def test_present_day_countries_outside_the_sovereign_list():
    assert place_phrase("Netherlands", 1300) == "in the modern-day Netherlands"
    assert place_phrase("Netherlands", 1940) == "in the Netherlands"
    assert place_phrase("Isle of Man", 1100) == "in the Isle of Man"


def test_articles_for_names_needing_the():
    assert place_phrase("Comoros", 1500) == "in the modern-day Comoros"
    assert place_phrase("The Gambia", 2000) == "in the Gambia"
    assert place_phrase("Orange Free State", 1880) == "in the Orange Free State"
    assert place_phrase("Independent State of Croatia", 1942) == "in the Independent State of Croatia"


def test_every_display_name_is_a_present_day_country_or_a_known_place():
    from haam.data.country_founded import DISPLAY
    places = {"Isle of Man", "Faroe Islands"}  # present-day places, not states: no founding year
    assert set(DISPLAY) - set(FOUNDED) <= places
