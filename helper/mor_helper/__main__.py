import sys

if len(sys.argv) > 1 and sys.argv[1] in ("register", "unregister"):  # (Firefox passes a manifest's path instead)
    from mor_helper.register import main as setup
    sys.exit(setup(sys.argv[1]))

from mor_helper.host import main

sys.exit(main())
