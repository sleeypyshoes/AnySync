AnySync 0.12.0

- Fixed: a proxy that Final Cut can't open no longer stops the whole import. AnySync leaves that proxy out, uses the original clip instead, and tells you how many it left out.
- Fixed: Deliver now sends .LRV and .LRF camera proxies as .mp4, so editors can open them.
- Fixed: in a shoot folder with Footage and Audio folders inside, each camera and recorder now gets its own track. Before, two microphones could end up on one track.
- AnySync's own exports and review videos are no longer read as footage when you scan a shoot again.
- The report now lists any files that could not be used, and why.
- Full screen: press F11 or the new button at the top right, and Escape to leave. The window opens where you left it.
- Saved projects are now called shoots. Nothing else about them has changed.
- Works with shared GORILLAGEAR Studio shoot folders: the sync is kept with the footage, so another computer can carry on without syncing again.
- For other programs: AnySync --sync followed by a folder syncs and exports it with no window. The README has the details.
