"""A small window that accepts dropped files, like a video editor would. Prints the addresses it gets."""
import sys
import gi
gi.require_version("Gdk", "3.0")
gi.require_version("Gtk", "3.0")
from gi.repository import Gdk, Gtk

win = Gtk.Window(title="Drop target")
win.set_default_size(260, 300)
win.add(Gtk.Label(label="drop here"))
win.drag_dest_set(Gtk.DestDefaults.ALL, [], Gdk.DragAction.COPY)
win.drag_dest_add_uri_targets()


def received(_w, _ctx, _x, _y, data, _info, _time):
    print("ASKED", data.get_data_type(), len(data.get_uris()), flush=True)
    for uri in data.get_uris():
        print("DROPPED " + uri, flush=True)


win.connect("drag-data-received", received)
win.connect("destroy", Gtk.main_quit)
win.show_all()
print("READY", flush=True)
sys.exit(Gtk.main())
