"""Map collections: gallery, creation, sharing and editing via secret links."""

from flask import Blueprint, abort, current_app, flash, jsonify, redirect, render_template, request, url_for
from flask_wtf.csrf import generate_csrf
from sqlalchemy import func, select

from haam import collections_service as service
from haam import game
from haam import mail
from haam.auth import is_admin
from haam.collections_service import CollectionError, CustomEntryData, DuplicateEntry
from haam.dates import format_year, parse_year_input
from haam.events import find_approved, public_id, public_ids_to_events
from haam.extensions import csrf, db
from haam.forms import (ActionForm, CollectionForm, CustomEntryForm, EntryEventEditForm, EventEntryForm,
                        NewCollectionForm, ReportForm, SearchCollectionForm, SuggestionForm, TagEntriesForm)
from haam.ratelimit import limit
from haam.story import collection_story
from haam.models import Category, Event, Status, Tag, event_tags

bp = Blueprint("collections", __name__, url_prefix="/collections")


@bp.after_request
def private_headers(response):
    # Collection URLs contain secret tokens: keep them out of search engines and
    # out of the Referer header. "strict-origin" sends only the site's address
    # (never the path with the token), which OpenStreetMap's tile servers require.
    response.headers["X-Robots-Tag"] = "noindex, nofollow"
    response.headers["Referrer-Policy"] = "strict-origin"
    return response


def _collection_or_404(view_token: str):
    collection = service.get_by_view_token(view_token)
    if collection is None:
        abort(404)
    return collection


def _wants_json() -> bool:
    """A fetch() from the manage page (it asks for JSON) rather than a plain form submission."""
    return request.accept_mimetypes.best_match(["text/html", "application/json"]) == "application/json"


def _editable_or_redirect(view_token: str):
    """The collection, if this browser may edit it; otherwise ``(None, redirect)`` (403 for fetch)."""
    collection = _collection_or_404(view_token)
    if service.can_edit(collection):
        return collection, None
    if _wants_json():
        return None, (jsonify(error="Open the collection's edit link to change it."), 403)
    flash("Open the collection's edit link to change it.", "error")
    return None, redirect(url_for("collections.view", view_token=view_token))


def _viewable_or_410(view_token: str):
    """The collection and whether this browser may edit it; hidden ones only for owners/admins."""
    collection = _collection_or_404(view_token)
    editable = service.can_edit(collection)
    if collection.is_hidden and not (editable or is_admin()):
        abort(410)
    return collection, editable


def _row_id(public: int | None) -> int:
    """The row id of the approved event with this public id; -1 when there is none (an id no row has)."""
    event = find_approved(public)
    return event.id if event is not None else -1


def _tag_choices(first: str) -> list[tuple[int, str]]:
    """Tags that have approved events, oldest first, as "Name (years) – N events"."""
    counts = dict(db.session.execute(
        select(event_tags.c.tag_id, func.count(Event.id)).join(Event, Event.id == event_tags.c.event_id)
        .where(Event.status == Status.APPROVED).group_by(event_tags.c.tag_id)).all())
    tags = [t for t in db.session.scalars(select(Tag)) if counts.get(t.id)]
    tags.sort(key=lambda t: (t.sort_year, t.name))
    # The extra attributes feed the searchable tag picker (tag-combobox.js); the label is for
    # the plain <select> that is left without JavaScript.
    return [(0, first, {})] + [
        (t.id, f"{t.name} ({t.display_range}) – {_events(counts[t.id])}",
         {"data-name": t.name, "data-range": t.display_range, "data-count": counts[t.id]})
        for t in tags]


def _events(count: int) -> str:
    return f"{count:,} event{'' if count == 1 else 's'}"


def _tag_message(result, tag_name: str) -> tuple[str, str]:
    text = f"Added {result.added} event{'s' if result.added != 1 else ''} tagged “{tag_name}”."
    if result.already:
        text += f" {result.already} were already in the collection."
    if result.no_room:
        text += (f" {result.no_room} did not fit: a collection holds at most {service.MAX_ENTRIES} entries "
                 "– narrow the years to choose which.")
    return text, "warning" if result.no_room else "success"


def _share_url(collection) -> str:
    return url_for("collections.view", view_token=collection.view_token, _external=True)


def _claim_url(collection, edit_token: str) -> str:
    return url_for("collections.claim", view_token=collection.view_token, edit_token=edit_token, _external=True)


def _edit_url(collection) -> str | None:
    """The edit link, only on the first manage page after creating or claiming (it is not kept)."""
    token = service.pop_fresh_edit_token(collection)
    return _claim_url(collection, token) if token else None


def _email_links(email: str, collection, edit_token: str) -> None:
    """Send the share and edit links once; any failure (or a used-up limit) is the same warning."""
    try:
        if not mail.may_send(email):
            raise mail.MailError("email limit reached")
        mail.send_links(email, _share_url(collection), _claim_url(collection, edit_token))
    except Exception as error:  # the collection exists; nothing here may turn into a 500
        current_app.logger.warning("Could not email the links of collection %s: %s", collection.id, error)
        flash("We could not send the email. Copy your edit link from this page now: it is shown only once.",
              "warning")
    else:
        flash("We emailed you the share and edit links. We have not stored your address.", "success")


# ------------------------------------------------------------------ public

@bp.get("/")
def index():
    page = max(request.args.get("page", 1, type=int), 1)
    q = request.args.get("q", "").strip()[:200]
    category = next((c for c in Category if c.value == request.args.get("category")), None)
    raw_from, raw_to = request.args.get("year_from", "").strip()[:20], request.args.get("year_to", "").strip()[:20]
    year_from, year_to = parse_year_input(raw_from), parse_year_input(raw_to)
    search = {"q": q, "category": category.value if category else "", "year_from": raw_from, "year_to": raw_to,
              "bad_year": bool((raw_from and year_from is None) or (raw_to and year_to is None))}
    if q or category or year_from is not None or year_to is not None:
        hits, total = service.search_public(q, category, year_from, year_to, page=page)
        return render_template("collections/index.html", search=search, searching=True, hits=hits, total=total,
                               terms=service.parse_query(q), categories=list(Category), page=page,
                               pages=max((total + 23) // 24, 1), mine=[], public=[])
    public, total = service.public_collections(page=page)
    return render_template(
        "collections/index.html",
        search=search, searching=False, categories=list(Category),
        mine=service.my_collections(),
        public=public,
        page=page,
        pages=max((total + 23) // 24, 1),
    )


@bp.route("/new", methods=["GET", "POST"])
@limit("collection-create", 10, 3600, methods=("POST",))
def new():
    form = NewCollectionForm()
    form.tag_id.choices = _tag_choices("No – start empty")
    # "New collection with this event" on the map links here with ?event=<public id>.
    first_event = find_approved(request.values.get("event", type=int))
    # "Make a collection" on a tag page links here with ?tag=<id>.
    preset_id = request.args.get("tag", type=int) if request.method == "GET" else None
    preset = db.session.get(Tag, preset_id) if preset_id else None
    if preset is not None:
        form.tag_id.data = preset.id
        form.title.data = form.title.data or preset.name
    if form.validate_on_submit():
        collection, edit_token = service.create_collection(
            form.title.data, form.description.data or "", form.is_public.data)
        service.remember(collection, edit_token)
        flash("Collection created. Save your edit link somewhere safe – it is shown only once and is the "
              "only way to edit this collection from another browser.", "success")
        if first_event is not None:
            service.add_event(collection, first_event.id, "")
        tag = db.session.get(Tag, form.tag_id.data) if form.tag_id.data else None
        if tag is not None:
            result = service.add_tag_events(collection, tag.id, form.year_from.year, form.year_to.year)
            flash(*_tag_message(result, tag.name))
        email = (form.email.data or "").strip()
        if email and mail.configured():
            _email_links(email, collection, edit_token)
        return redirect(url_for("collections.manage", view_token=collection.view_token))
    return render_template("collections/new.html", form=form, first_event=first_event,
                           mail_enabled=mail.configured()), 400 if form.errors else 200


# --------------------------------------------------- a collection from a search

MAX_SEARCH_IDS = 2000  # ids read from a request; far more than a collection holds


def _search_events(raw: str) -> list[Event]:
    """The approved events named by comma-separated public ids, oldest first (unknown ids are ignored)."""
    ids = []
    for part in (raw or "").replace(" ", "").split(",")[:MAX_SEARCH_IDS]:
        if part.isdecimal() and len(part) <= 10:
            ids.append(int(part))
    return service.date_order(public_ids_to_events(ids))


def _render_from_search(form, found: list[Event], status: int = 200):
    return render_template("collections/new.html", form=form, first_event=None, mail_enabled=mail.configured(),
                           search_count=min(len(found), service.MAX_ENTRIES), search_total=len(found),
                           max_entries=service.MAX_ENTRIES), status


@bp.post("/from-search")
@csrf.exempt  # shows a form and changes nothing; the form that creates the collection carries a CSRF token
@limit("collection-search", 30, 3600)
def from_search():
    """The map's "New collection from these N events": the ``ids`` shown, and a suggested ``title``."""
    found = _search_events(request.form.get("ids", ""))
    if not found:
        flash("None of those events could be found. Try the search again.", "error")
        return redirect(url_for("public.index"))
    form = SearchCollectionForm(formdata=None, title=request.form.get("title", "").strip()[:200],
                                ids=",".join(str(public_id(e)) for e in found[:service.MAX_ENTRIES]))
    return _render_from_search(form, found)


@bp.post("/from-search/create")
@limit("collection-create", 10, 3600)
def create_from_search():
    form = SearchCollectionForm()
    found = _search_events(form.ids.data)
    if not found:
        flash("None of those events could be found. Try the search again.", "error")
        return redirect(url_for("public.index"))
    if not form.validate_on_submit():
        return _render_from_search(form, found, 400)
    collection, edit_token = service.create_collection(form.title.data, form.description.data or "",
                                                       form.is_public.data)
    service.remember(collection, edit_token)
    result = service.add_events(collection, found)
    flash("Collection created. Save your edit link somewhere safe – it is shown only once and is the "
          "only way to edit this collection from another browser.", "success")
    flash(f"Added {result.added} event{'s' if result.added != 1 else ''} from your search"
          + (f"; {result.no_room} did not fit (a collection holds at most {service.MAX_ENTRIES})."
             if result.no_room else "."), "warning" if result.no_room else "success")
    email = (form.email.data or "").strip()
    if email and mail.configured():
        _email_links(email, collection, edit_token)
    return redirect(url_for("collections.manage", view_token=collection.view_token))


@bp.get("/mine.json")
def mine():
    """The collections this browser may edit, for the map's "Add to collection" button."""
    collections = service.my_collections()
    event_ids = service.my_event_ids(collections)
    response = jsonify({
        # Only for browsers that can edit something: others get no session cookie from the map.
        "csrf_token": generate_csrf() if collections else None,
        "new_url": url_for("collections.new"),
        "collections": [_mine_dict(c, event_ids[c.id]) for c in collections],
    })
    response.cache_control.no_store = True
    return response


def _mine_dict(collection, event_ids: list[int]) -> dict:
    return {
        "title": collection.title,
        "url": url_for("collections.view", view_token=collection.view_token),
        "add_url": url_for("collections.add_event_json", view_token=collection.view_token),
        "event_ids": event_ids,
    }


@bp.errorhandler(410)
def gone(_error):
    return render_template("error.html", code=410, message="This collection has been hidden by an editor."), 410


@bp.get("/<view_token>")
def view(view_token: str):
    collection, editable = _viewable_or_410(view_token)
    # The quiz refuses collections with too few playable events: offer it only when it plays.
    ids = game.collection_event_ids(collection.view_token) if collection.entries else None
    quiz_ok = ids is not None and len(ids) >= game.MIN_COLLECTION_EVENTS
    return render_template(
        "collections/view.html",
        collection=collection,
        editable=editable,
        quiz_ok=quiz_ok,
        share_url=_share_url(collection),
        entries_data=[entry.to_dict() for entry in collection.entries],
        report_form=ReportForm(),
        suggestion_form=SuggestionForm(formdata=None),
        action_form=ActionForm(),
    )


@bp.get("/<view_token>/map")
def full_map(view_token: str):
    """The main map's page – filters, search, timeline – with only this collection's entries."""
    collection, editable = _viewable_or_410(view_token)
    return render_template("map.html", collection=collection, editable=editable,
                           events_url=url_for("collections.map_data", view_token=view_token))


def _story_page(view_token: str, embed: bool):
    collection, _ = _viewable_or_410(view_token)
    return render_template("story.html", story=collection_story(collection), embed=embed)


@bp.get("/<view_token>/story")
def story(view_token: str):
    """The collection played step by step, full screen."""
    return _story_page(view_token, embed=False)


@bp.get("/<view_token>/embed")
def embed(view_token: str):
    """The same story for an <iframe>; see ``security_headers`` in haam/__init__.py."""
    return _story_page(view_token, embed=True)


@bp.get("/<view_token>/map.json")
def map_data(view_token: str):
    collection, _ = _viewable_or_410(view_token)
    return jsonify([entry.to_map_dict() for entry in collection.entries])


@bp.post("/<view_token>/report")
@limit("collection-report", 5, 3600)
def report(view_token: str):
    collection = _collection_or_404(view_token)
    form = ReportForm()
    if form.validate_on_submit():
        service.report(collection, form.reason.data)
        flash("Thank you. An editor will look at this collection.", "success")
    else:
        flash("Please say briefly what is wrong.", "error")
    return redirect(url_for("collections.view", view_token=view_token))


@bp.get("/<view_token>/edit/<edit_token>")
def claim(view_token: str, edit_token: str):
    """The secret edit link: remember edit access in this browser, then open the editor."""
    collection = _collection_or_404(view_token)
    if not service.check_edit_token(collection, edit_token):
        abort(404)  # don't reveal whether the collection exists
    service.remember(collection, edit_token)
    return redirect(url_for("collections.manage", view_token=view_token))


@bp.post("/<view_token>/copy")
@limit("collection-copy", 10, 3600)
def copy(view_token: str):
    """Use as a base for my own collection: an unlisted copy that this browser can edit."""
    source, _ = _viewable_or_410(view_token)
    if not ActionForm().validate_on_submit():
        abort(400)
    new_collection, edit_token = service.copy_collection(source)
    service.remember(new_collection, edit_token)
    flash("This is your own copy. Save your edit link – it is shown only once. "
          "The copy is unlisted until you list it in the settings.", "success")
    return redirect(url_for("collections.manage", view_token=new_collection.view_token))


@bp.post("/<view_token>/suggest")
@limit("collection-suggest", 10, 3600)
def suggest(view_token: str):
    """A visitor suggests an entry; the owner decides on the manage page."""
    collection, _ = _viewable_or_410(view_token)
    form = SuggestionForm()
    if form.validate_on_submit():
        try:
            service.suggest(collection, _row_id(form.event_id.data) if form.event_id.data else None, form.title.data or "", form.link.data or "",
                            form.message.data or "")
        except CollectionError as error:
            flash(error.message, "error")
        else:
            flash("Thank you. The owner of the collection will see your suggestion.", "success")
    else:
        errors = [message for messages in form.errors.values() for message in messages]
        flash(errors[0] if errors else "Please check the form and try again.", "error")
    return redirect(url_for("collections.view", view_token=view_token, _anchor="suggest"))


# ----------------------------------------------------------------- editing

@bp.get("/<view_token>/manage")
def manage(view_token: str):
    collection, denied = _editable_or_redirect(view_token)
    if denied:
        return denied
    custom_form, suggestion_id = None, None
    suggestion = service.get_suggestion(collection, request.args.get("suggestion", type=int) or 0)
    if suggestion is not None and not suggestion.event_id:  # "Accept" on a free-text suggestion
        custom_form = CustomEntryForm(formdata=None, title=suggestion.title, link=suggestion.link or "",
                                      note=suggestion.message)
        suggestion_id = suggestion.id
    return _render_manage(collection, custom_form=custom_form, suggestion_id=suggestion_id)


def _render_manage(collection, *, settings_form=None, custom_form=None, event_form=None, tag_form=None,
                   suggestion_id=None, status=200):
    settings_form = settings_form or CollectionForm(
        formdata=None, title=collection.title, description=collection.description,
        is_public=collection.is_public)
    tag_form = tag_form or TagEntriesForm(formdata=None)
    tag_form.tag_id.choices = _tag_choices("Choose a tag…")
    return render_template(
        "collections/manage.html",
        collection=collection,
        share_url=_share_url(collection),
        edit_url=_edit_url(collection),
        settings_form=settings_form,
        custom_form=custom_form or CustomEntryForm(formdata=None),
        event_form=event_form or EventEntryForm(formdata=None),
        tag_form=tag_form,
        max_entries=service.MAX_ENTRIES,
        action_form=ActionForm(),
        suggestion_id=suggestion_id,
    ), status


@bp.post("/<view_token>/settings")
def settings(view_token: str):
    collection, denied = _editable_or_redirect(view_token)
    if denied:
        return denied
    form = CollectionForm()
    if not form.validate_on_submit():
        return _render_manage(collection, settings_form=form, status=400)
    service.update_settings(collection, form.title.data, form.description.data or "", form.is_public.data)
    flash("Settings saved.", "success")
    return redirect(url_for("collections.manage", view_token=view_token))


@bp.post("/<view_token>/entries/event")
def add_event(view_token: str):
    collection, denied = _editable_or_redirect(view_token)
    if denied:
        return denied
    form = EventEntryForm()
    if not form.validate_on_submit():
        return _render_manage(collection, event_form=form, status=400)
    try:
        entry = service.add_event(collection, _row_id(form.event_id.data), form.note.data or "")
    except CollectionError as error:
        flash(error.message, "error")
        return _render_manage(collection, event_form=form, status=400)
    flash(f"Added “{entry.title}”.", "success")
    return redirect(url_for("collections.manage", view_token=view_token, _anchor="entries"))


@bp.post("/<view_token>/entries/event.json")
def add_event_json(view_token: str):
    """Add a main-map event from the map's details panel: ``{"event_id": <public id>}``.

    CSRF is checked like every POST (the page sends the token in ``X-CSRFToken``).
    """
    collection = _collection_or_404(view_token)
    if not service.can_edit(collection):
        return jsonify(error="Open the collection's edit link to change it."), 403
    event_id = (request.get_json(silent=True) or {}).get("event_id")
    if not isinstance(event_id, int) or isinstance(event_id, bool):
        return jsonify(error="Say which event to add."), 400
    try:
        entry = service.add_event(collection, _row_id(event_id), "")
    except DuplicateEntry as error:
        return jsonify(error=error.message), 409
    except CollectionError as error:
        return jsonify(error=error.message), 400
    return jsonify(message=f"Added “{entry.title}” to “{collection.title}”.",
                   collection=_mine_dict(collection, service.my_event_ids([collection])[collection.id])), 201


@bp.post("/<view_token>/entries/tag")
def add_tag(view_token: str):
    collection, denied = _editable_or_redirect(view_token)
    if denied:
        return denied
    form = TagEntriesForm()
    form.tag_id.choices = _tag_choices("Choose a tag…")
    valid = form.validate_on_submit()
    tag = db.session.get(Tag, form.tag_id.data) if valid and form.tag_id.data else None
    if tag is None:
        if valid:
            form.tag_id.errors = ["Choose a tag from the list."]
        return _render_manage(collection, tag_form=form, status=400)
    result = service.add_tag_events(collection, tag.id, form.year_from.year, form.year_to.year)
    flash(*_tag_message(result, tag.name))
    return redirect(url_for("collections.manage", view_token=view_token, _anchor="entries"))


@bp.post("/<view_token>/entries/custom")
def add_custom(view_token: str):
    collection, denied = _editable_or_redirect(view_token)
    if denied:
        return denied
    form = CustomEntryForm()
    suggestion = service.get_suggestion(collection, request.form.get("suggestion_id", type=int) or 0)
    suggestion_id = suggestion.id if suggestion else None
    if not form.validate_on_submit():
        return _render_manage(collection, custom_form=form, suggestion_id=suggestion_id, status=400)
    try:
        entry = service.add_custom(collection, CustomEntryData.from_form(form))
    except CollectionError as error:
        flash(error.message, "error")
        return _render_manage(collection, custom_form=form, suggestion_id=suggestion_id, status=400)
    if suggestion is not None:  # the suggestion that prefilled the form is dealt with
        service.dismiss_suggestion(suggestion)
    flash(f"Added “{entry.title}”." + (" ★ Wikipedia article found." if entry.wiki_verified else ""), "success")
    return redirect(url_for("collections.manage", view_token=view_token, _anchor="entries"))


@bp.post("/<view_token>/suggestions/<int:suggestion_id>/<any(accept, dismiss):action>")
def decide_suggestion(view_token: str, suggestion_id: int, action: str):
    """Accept (an event becomes an entry) or dismiss a suggestion."""
    collection, denied = _editable_or_redirect(view_token)
    if denied:
        return denied
    suggestion = service.get_suggestion(collection, suggestion_id)
    if suggestion is None:
        abort(404)
    if not ActionForm().validate_on_submit():
        abort(400)
    anchor = "suggestions"
    if action == "dismiss":
        service.dismiss_suggestion(suggestion)
        flash("Suggestion dismissed.", "success")
    elif suggestion.event_id:
        try:
            entry = service.accept_suggestion(collection, suggestion)
        except CollectionError as error:
            flash(error.message, "error")
        else:
            flash(f"Added “{entry.title}”." if entry else "That event is already in the collection.", "success")
            anchor = "entries"
    else:
        return redirect(url_for("collections.manage", view_token=view_token, suggestion=suggestion.id,
                                _anchor="add-custom"))
    return redirect(url_for("collections.manage", view_token=view_token, _anchor=anchor))


@bp.route("/<view_token>/entries/<int:entry_id>/edit", methods=["GET", "POST"])
def edit_entry(view_token: str, entry_id: int):
    collection, denied = _editable_or_redirect(view_token)
    if denied:
        return denied
    entry = service.get_entry(collection, entry_id)
    if entry is None:
        abort(404)

    if entry.is_event:
        if request.method == "GET":
            form = EntryEventEditForm(formdata=None, note=entry.note,
                                      lat=entry.custom_lat if entry.moved else None,
                                      lon=entry.custom_lon if entry.moved else None)
        else:
            form = EntryEventEditForm()
    elif request.method == "GET":
        form = CustomEntryForm(
            formdata=None, title=entry.custom_title, year=format_year(entry.custom_year),
            date_label=entry.custom_date_label, category=entry.category.value,
            lat=entry.custom_lat, lon=entry.custom_lon, summary=entry.custom_summary,
            link=entry.link or "", note=entry.note)
    else:
        form = CustomEntryForm()

    valid = request.method == "POST" and form.validate_on_submit()
    reset = request.form.get("reset") == "1"
    if valid and entry.is_event and not reset and (form.lat.data is None) != (form.lon.data is None):
        form.lat.errors = ["Give both latitude and longitude, or leave both empty."]
        valid = False
    if valid:
        if entry.is_event:
            service.update_note(entry, form.note.data or "")
            service.move_entry(entry, None if reset else form.lat.data, None if reset else form.lon.data)
        else:
            service.update_custom(entry, CustomEntryData.from_form(form))
        flash("Entry saved.", "success")
        return redirect(url_for("collections.manage", view_token=view_token, _anchor="entries"))
    return render_template("collections/entry_edit.html", collection=collection, entry=entry,
                           form=form), 400 if form.errors else 200


def _entries_done(view_token: str, message: str, collection, *, anchor_id: int | None = None, **data):
    """Answer a change to the entry list: JSON for fetch(), else flash and back to the list."""
    if _wants_json():
        return jsonify(message=message, count=len(collection.entries), **data)
    flash(message, "success")
    anchor = f"entry-{anchor_id}" if anchor_id else "entries"
    return redirect(url_for("collections.manage", view_token=view_token, _anchor=anchor))


def _entries_error(view_token: str, message: str, status: int = 400):
    if _wants_json():
        return jsonify(error=message), status
    flash(message, "error")
    return redirect(url_for("collections.manage", view_token=view_token, _anchor="entries"))


def _next_entry_id(collection, removed_ids: set[int]) -> int | None:
    """The first entry after the first removed one that stays – where the no-JS page jumps back to."""
    seen_removed = False
    for entry in collection.entries:
        if entry.id in removed_ids:
            seen_removed = True
        elif seen_removed:
            return entry.id
    return None


def _remove(view_token: str, collection, entry_ids: list[int]):
    if not ActionForm().validate_on_submit():
        return _entries_error(view_token, "The form expired – reload the page and try again.")
    anchor_id = _next_entry_id(collection, set(entry_ids))
    # Read titles and ids now: removed rows can't be read after the commit.
    chosen = [(entry.id, entry.title) for entry in collection.entries if entry.id in set(entry_ids)]
    if not chosen:
        return _entries_error(view_token, "Select the entries to remove first.")
    service.remove_entries(collection, [entry_id for entry_id, _ in chosen])
    message = f"Removed “{chosen[0][1]}”." if len(chosen) == 1 else f"Removed {len(chosen)} entries."
    return _entries_done(view_token, message, collection, anchor_id=anchor_id,
                         removed=[entry_id for entry_id, _ in chosen])


@bp.post("/<view_token>/entries/<int:entry_id>/delete")
def delete_entry(view_token: str, entry_id: int):
    collection, denied = _editable_or_redirect(view_token)
    if denied:
        return denied
    if service.get_entry(collection, entry_id) is None:
        abort(404)
    return _remove(view_token, collection, [entry_id])


@bp.post("/<view_token>/entries/remove")
def remove_entries(view_token: str):
    """Remove several entries at once (the checkboxes on the manage page)."""
    collection, denied = _editable_or_redirect(view_token)
    if denied:
        return denied
    return _remove(view_token, collection, request.form.getlist("entry_id", type=int))


@bp.post("/<view_token>/entries/order")
def reorder_entries(view_token: str):
    """Save a new order (drag and drop): ``entry_id`` lists every entry once, first to last."""
    collection, denied = _editable_or_redirect(view_token)
    if denied:
        return denied
    if not ActionForm().validate_on_submit():
        return _entries_error(view_token, "The form expired – reload the page and try again.")
    try:
        service.reorder_entries(collection, request.form.getlist("entry_id", type=int))
    except CollectionError as error:
        return _entries_error(view_token, error.message, 409)
    return _entries_done(view_token, "Order saved.", collection)


@bp.post("/<view_token>/entries/<int:entry_id>/move")
def move_entry(view_token: str, entry_id: int):
    """Move one entry a place up or down (the arrow buttons, also without JavaScript)."""
    collection, denied = _editable_or_redirect(view_token)
    if denied:
        return denied
    entry = service.get_entry(collection, entry_id)
    if entry is None:
        abort(404)
    step = {"up": -1, "down": 1}.get(request.form.get("direction", ""))
    if step is None or not ActionForm().validate_on_submit():
        return _entries_error(view_token, "Choose up or down.")
    service.move_entry_by(entry, step)
    return _entries_done(view_token, f"Moved “{entry.title}” {request.form['direction']}.", collection,
                         anchor_id=entry.id, position=entry.position)


@bp.post("/<view_token>/delete")
def delete(view_token: str):
    collection, denied = _editable_or_redirect(view_token)
    if denied:
        return denied
    if not ActionForm().validate_on_submit():
        abort(400)
    service.forget(collection.id)
    service.delete_collection(collection)
    flash("Collection deleted.", "success")
    return redirect(url_for("collections.index"))


@bp.post("/<view_token>/forget")
def forget(view_token: str):
    """Stop remembering edit access in this browser (e.g. on a shared computer)."""
    collection = _collection_or_404(view_token)
    if ActionForm().validate_on_submit():
        service.forget(collection.id)
        flash("This browser no longer has edit access. You can still use your edit link.", "success")
    return redirect(url_for("collections.view", view_token=view_token))
