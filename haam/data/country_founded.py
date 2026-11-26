"""When the current countries in ``Event.country`` began, for "took place in modern-day X".

``Event.country`` mixes historical states ("Fatimid Caliphate", "Republic of Venice"), which
read correctly as they are, and present-day countries from Wikidata (P17), which can be wrong
for the event's time: the Battle of Hippo Regius (46 BC) did not take place "in Algeria".

``FOUNDED`` holds, for each present-day country used by the events, the year from which a
state continuously identifiable as that country existed (same core identity, usually the same
name, whatever its later regime or constitution). An event before that year took place in
"modern-day X". Where sources disagree the later year is used: "modern-day X" is never wrong,
"in X" can be. Built 2026-11-26 from Wikidata P571 and an independent model check, with the
disputed rows decided by hand; years are approximate by design.

``DISPLAY`` gives the name as it reads after "in": "the United States", "China".
"""

FOUNDED: dict[str, int] = {
    # Present-day countries that are not sovereign states in Wikidata, but read as countries.
    "Netherlands": 1581,  # Act of Abjuration; the Dutch Republic
    "Denmark": 958,  # Harald Bluetooth
    "Northern Ireland": 1921,  # Government of Ireland Act
    "China": -221,  # as "People's Republic of China" below (one event uses the short name)
    "United States": 1776,  # Declaration of Independence
    "France": 843,  # Treaty of Verdun West Francia; Capetian continuity
    "Italy": 1861,  # Unification of Italy
    "Germany": 1871,  # German Empire unification
    "Poland": 966,  # Baptism of Mieszko I; earlier Polish tribal state
    "Japan": 701,  # Taiho Code; the -660 founding is legendary
    "Turkey": 1923,  # Republic successor to Ottoman Empire
    "Ukraine": 1991,  # Independence from USSR; Kievan Rus roots earlier
    "Spain": 1479,  # Union of Castile and Aragon
    "United Kingdom": 1707,  # Acts of Union England and Scotland
    "India": 1947,  # Independence
    "Greece": 1822,  # First National Assembly proclaims the Greek state
    "Russia": 1547,  # Tsardom of Russia, the first state named Russia
    "Syria": 1946,  # Independence from France
    "People's Republic of China": -221,  # Qin unification; PRC founded 1949
    "Iraq": 1921,  # Kingdom of Iraq under British mandate
    "Canada": 1867,  # Confederation
    "Belgium": 1830,  # Independence from Netherlands
    "Mexico": 1821,  # Independence from Spain
    "Philippines": 1898,  # Independence declared; recognized later
    "Afghanistan": 1747,  # Durrani Empire founding
    "Iran": 1501,  # Safavid state, the start of continuous modern Iran
    "Sweden": 970,  # Kingdom under Eric the Victorious
    "Switzerland": 1291,  # Traditional federal charter; independence 1648
    "Palestine": 1988,  # State of Palestine declared
    "Egypt": -3100,  # Unification of Upper and Lower Egypt
    "Bosnia and Herzegovina": 1992,  # Independence from Yugoslavia; medieval kingdom earlier
    "Indonesia": 1945,  # Proclamation of independence
    "South Africa": 1910,  # Union of South Africa
    "Romania": 1859,  # United Principalities
    "Croatia": 925,  # Tomislav kingdom
    "Lebanon": 1943,  # Independence from France
    "Algeria": 1962,  # Independence
    "Australia": 1901,  # Federation
    "Argentina": 1816,  # Declaration of Independence
    "Libya": 1951,  # Independence
    "Bulgaria": 681,  # First Bulgarian Empire
    "Saudi Arabia": 1932,  # Kingdom of Saudi Arabia proclaimed
    "Vietnam": 968,  # Dai Co Viet under Dinh dynasty
    "Sudan": 1956,  # Independence
    "Brazil": 1822,  # Independence
    "South Korea": 1948,  # Republic of Korea; earlier Korean states existed
    "Nigeria": 1914,  # Amalgamation of colonial territories
    "Ireland": 1922,  # Irish Free State
    "Mali": 1960,  # Independence; Mali Empire was separate
    "Morocco": 788,  # Idrisid dynasty
    "Israel": 1948,  # Independence
    "Norway": 872,  # Harald Fairhair unification
    "Yemen": 1990,  # Unification
    "Hungary": 1000,  # Kingdom founded by Stephen I
    "Belarus": 1991,  # Independence; Polotsk principality earlier
    "Czech Republic": 1993,  # Independence; Czechoslovakia before
    "Estonia": 1918,  # Independence
    "Pakistan": 1947,  # Independence
    "Portugal": 1143,  # Treaty of Zamora kingdom recognized
    "Peru": 1821,  # Independence
    "Serbia": 1217,  # Kingdom; Serbian principalities earlier
    "Bangladesh": 1971,  # Independence
    "Finland": 1917,  # Independence
    "Sri Lanka": 1948,  # Independence as Ceylon; earlier kingdoms existed
    "Chile": 1818,  # Independence
    "Ethiopia": 1270,  # Solomonic dynasty; Aksumite roots earlier
    "Tunisia": 1956,  # Independence; Hafsid state earlier
    "Austria": 1156,  # Duchy of Austria
    "Venezuela": 1811,  # Declaration of Independence
    "Somalia": 1960,  # Independence
    "Latvia": 1918,  # Independence
    "Georgia": 1008,  # Kingdom of Georgia unified
    "Myanmar": 1948,  # Independence as Burma
    "Azerbaijan": 1918,  # Democratic Republic; medieval states earlier
    "Lithuania": 1236,  # Grand Duchy of Lithuania
    "North Macedonia": 1991,  # Independence
    "Albania": 1912,  # Independence
    "New Zealand": 1907,  # Dominion status
    "Burkina Faso": 1960,  # Independence
    "Colombia": 1819,  # Gran Colombia; Republic formed
    "Cuba": 1902,  # Republic independence
    "Malaysia": 1963,  # Federation of Malaysia formed; Malaya 1957
    "Haiti": 1804,  # Independence
    "Armenia": 1918,  # First Republic; ancient kingdoms earlier
    "Niger": 1960,  # Independence
    "Taiwan": 1949,  # Republic of China government on Taiwan
    "Papua New Guinea": 1975,  # Independence
    "Cameroon": 1960,  # Independence
    "Uzbekistan": 1991,  # Independence
    "North Korea": 1948,  # DPRK founded
    "Uruguay": 1825,  # Declaration of independence
    "Paraguay": 1811,  # Independence
    "Democratic Republic of the Congo": 1960,  # Independence
    "Uganda": 1962,  # Independence
    "Montenegro": 1878,  # Recognized principality; Zeta earlier
    "Chad": 1960,  # Independence
    "Jordan": 1946,  # Independence
    "Thailand": 1238,  # Sukhothai Kingdom
    "Slovakia": 1993,  # Independence; Czechoslovakia earlier
    "Kosovo": 2008,  # Declaration of Independence
    "Vatican City": 1929,  # Lateran Treaty
    "Ecuador": 1830,  # Independence
    "Bolivia": 1825,  # Independence
    "Eritrea": 1993,  # Independence
    "Central African Republic": 1960,  # Independence
    "Nicaragua": 1821,  # Independence
    "Guatemala": 1821,  # Independence; republic formed later
    "Cyprus": 1960,  # Independence
    "Iceland": 930,  # Althing founded
    "El Salvador": 1821,  # Independence; republic formed later
    "Kazakhstan": 1991,  # Independence; Kazakh Khanate 1465 earlier
    "Nepal": 1768,  # Unification by the Shah dynasty
    "Moldova": 1991,  # Independence
    "Mauritania": 1960,  # Independence
    "Kenya": 1963,  # Independence
    "Ghana": 1957,  # Independence
    "Dominican Republic": 1844,  # Independence
    "Timor-Leste": 2002,  # Independence
    "Tajikistan": 1991,  # Independence
    "Slovenia": 1991,  # Independence
    "Tanzania": 1964,  # Union of Tanganyika and Zanzibar
    "South Sudan": 2011,  # Independence
    "Angola": 1975,  # Independence
    "Malta": 1964,  # Independence
    "Guinea-Bissau": 1974,  # Independence
    "Turkmenistan": 1991,  # Independence
    "Senegal": 1960,  # Independence
    "Oman": 1650,  # Ya"rubid dynasty
    "Solomon Islands": 1978,  # Independence
    "Panama": 1903,  # Independence from Colombia
    "United Arab Emirates": 1971,  # Federation formed
    "Burundi": 1962,  # Independence
    "Luxembourg": 1839,  # Treaty of London independence
    "Singapore": 1965,  # Separation from Malaysia
    "Kuwait": 1752,  # Sabah dynasty emirate
    "Rwanda": 1962,  # Independence; kingdom earlier
    "Jamaica": 1962,  # Independence
    "Honduras": 1821,  # Independence
    "Togo": 1960,  # Independence
    "Cambodia": 802,  # Khmer Empire founding
    "Mozambique": 1975,  # Independence
    "Sierra Leone": 1961,  # Independence
    "Fiji": 1970,  # Independence
    "Qatar": 1971,  # Independence
    "São Tomé and Príncipe": 1975,  # Independence
    "Grenada": 1974,  # Independence
    "Zimbabwe": 1980,  # Independence
    "Suriname": 1975,  # Independence
    "Guinea": 1958,  # Independence
    "Bahrain": 1971,  # Independence
    "Kyrgyzstan": 1991,  # Independence
    "Costa Rica": 1821,  # Independence
    "Cape Verde": 1975,  # Independence
    "Dominica": 1978,  # Independence
    "Saint Lucia": 1979,  # Independence
    "Madagascar": 1960,  # Independence; Merina kingdom earlier
    "Barbados": 1966,  # Independence
    "Belize": 1981,  # Independence
    "Namibia": 1990,  # Independence
    "Gabon": 1960,  # Independence
    "Saint Kitts and Nevis": 1983,  # Independence
    "Liberia": 1847,  # Independence declared
    "Comoros": 1975,  # Independence
    "Trinidad and Tobago": 1962,  # Independence
    "Zambia": 1964,  # Independence
    "Guyana": 1966,  # Independence
    "Mauritius": 1968,  # Independence
    "Laos": 1353,  # Lan Xang kingdom founding
    "Kiribati": 1979,  # Independence
    "Mongolia": 1911,  # Independence from Qing China
    "Ivory Coast": 1960,  # Independence
    "Kingdom of Denmark": 958,  # Harald Bluetooth unified Denmark
    "Benin": 1960,  # Independence; Dahomey kingdom earlier
    "The Gambia": 1965,  # Independence
    "Seychelles": 1976,  # Independence
    "Lesotho": 1966,  # Independence
    "Federated States of Micronesia": 1986,  # Compact of Free Association
    "Tonga": 1870,  # Kingdom unified under Tupou I
    "Palau": 1994,  # Independence
    "Eswatini": 1968,  # Independence; kingdom earlier
    "San Marino": 301,  # Traditional founding date
    "Samoa": 1962,  # Independence
    "Monaco": 1297,  # Grimaldi family takeover
    "Liechtenstein": 1719,  # Imperial principality formed
    "Equatorial Guinea": 1968,  # Independence
    "Kingdom of the Netherlands": 1581,  # Act of Abjuration Dutch state; kingdom 1815
    "Saint Vincent and the Grenadines": 1979,  # Independence
    "Bhutan": 1907,  # Wangchuck monarchy; earlier polities existed
    "Antigua and Barbuda": 1981,  # Independence
    "Marshall Islands": 1986,  # Compact of Free Association
}

DISPLAY: dict[str, str] = {
    "United States": "the United States",
    "United Kingdom": "the United Kingdom",
    "Philippines": "the Philippines",
    "Czech Republic": "the Czech Republic",
    "Democratic Republic of the Congo": "the Democratic Republic of the Congo",
    "Central African Republic": "the Central African Republic",
    "Dominican Republic": "the Dominican Republic",
    "United Arab Emirates": "the United Arab Emirates",
    "Solomon Islands": "the Solomon Islands",
    "Marshall Islands": "the Marshall Islands",
    "Federated States of Micronesia": "the Federated States of Micronesia",
    "Comoros": "the Comoros",
    "The Gambia": "the Gambia",
    "Kingdom of the Netherlands": "the Netherlands",
    "Netherlands": "the Netherlands",
    "Isle of Man": "the Isle of Man",
    "Faroe Islands": "the Faroe Islands",
    "Kingdom of Denmark": "Denmark",
    "People's Republic of China": "China",
}


# Historical states read with "the" when named by their kind ("the Fatimid Caliphate", "the
# Kingdom of Naples") but not when named like a country ("Nazi Germany", "Ancient Carthage").
_STATE_KINDS = {
    "Kingdom", "Empire", "Republic", "Duchy", "Principality", "Sultanate", "Caliphate", "Emirate",
    "Khanate", "Khaganate", "County", "Province", "Viceroyalty", "Captaincy", "Commonwealth",
    "Union", "Electorate", "Margraviate", "Despotate", "Tsardom", "Confederation", "Federation",
    "Raj", "Horde", "States", "Theme", "Protectorate", "Mandate", "Colony", "Dominion",
    "Shogunate", "Exarchate", "Eyalet", "Beylik", "Monarchy", "dynasty", "Grand", "Crown",
    "Colonies", "Regency", "Indies", "Territory", "Territories", "Settlements", "Audiencia",
    "eyalet", "vilayet", "emirate", "kingdom", "shogunate", "territory", "occupation", "zone",
    "Hetmanate", "Order", "Confederacy", "Land", "Free", "State",
}


def _with_article(name: str) -> str:
    words = name.split()
    if words[0] == "the" or not _STATE_KINDS & set(words):
        return name
    return "the " + name


def place_phrase(country: str | None, year: int | None) -> str | None:
    """"in modern-day Algeria", "in the United States", "in the Fatimid Caliphate"; None without a country.

    ``year`` is the event's year (negative = BC). Countries not in ``FOUNDED`` (historical
    states, regions) are used as they are.
    """
    if not country:
        return None
    name = DISPLAY.get(country) or (country if country in FOUNDED else _with_article(country))
    founded = FOUNDED.get(country)
    if founded is not None and year is not None and year < founded:
        # "the modern-day United States", but "modern-day Algeria"
        return f"in the modern-day {name[4:]}" if name.startswith("the ") else f"in modern-day {name}"
    return f"in {name}"
