import sys

if len(sys.argv) > 1 and sys.argv[1] in ("register", "unregister"):  # (Firefox passes a manifest's path instead)
    from mor_helper.register import main as setup
    sys.exit(setup(sys.argv[1]))

if len(sys.argv) > 1 and sys.argv[1] == "serve":  # Linux's background service, for sandboxed Firefox builds
    from mor_helper.service import main as serve
    sys.exit(serve())

from mor_helper.host import main

sys.exit(main())
