#include "args.h"
#include "CLI11/CLI11.hpp"
#include <cstdlib>
#include <iostream>

#ifndef _WIN32
#include <poll.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace
{
/// First non-empty line of stdin, trimmed (CR/LF/space). Empty when stdin has
/// nothing to give. This is what lets `fd NAME | inb4doc` open the match.
std::string first_stdin_line()
{
    std::string line;
    while (std::getline(std::cin, line))
    {
        auto end = line.find_last_not_of(" \t\r\n");
        if (end == std::string::npos)
            continue;
        auto begin = line.find_first_not_of(" \t");
        return line.substr(begin, end - begin + 1);
    }
    return {};
}

#ifndef _WIN32
/// True when stdin is a pipe (not a terminal, /dev/null or a file) — the shape
/// of `producer | inb4doc`. A desktop launcher hands over /dev/null instead.
bool stdin_is_pipe()
{
    struct stat st{};
    return fstat(STDIN_FILENO, &st) == 0 && S_ISFIFO(st.st_mode);
}

/// Wait up to `ms` for stdin to become readable (data or EOF).
bool stdin_ready(int ms)
{
    pollfd pfd{STDIN_FILENO, POLLIN, 0};
    return poll(&pfd, 1, ms) > 0;
}
#endif
} // namespace

parsed_args parse_args(int argc, char **argv)
{
    parsed_args args;

    // Firefox / the desktop handler pass an `inb4doc://…` deep link as `%u`,
    // i.e. a bare positional argument. Pull those out before handing argv to
    // CLI11 so they aren't mistaken for a content-root file/dir (and don't
    // trip the "not a .md file" validation).
    std::vector<std::string> filtered;
    filtered.reserve(static_cast<std::size_t>(argc));
    for (int i = 0; i < argc; ++i)
    {
        std::string a = argv[i];
        if (a.rfind("inb4doc://", 0) == 0)
        {
            args.open_uri = a;
            continue;
        }
        filtered.push_back(std::move(a));
    }

    std::vector<char *> argv2;
    argv2.reserve(filtered.size());
    for (auto &s : filtered)
        argv2.push_back(s.data());

    CLI::App app("inb4doc - desktop GUI for the editor");

    app.add_option("--host", args.host,
                   "Remote editor host (default 127.0.0.1; use with --port)");
    app.add_option("--port", args.port,
                   "Remote editor port (default 3000; use with --host)");
    app.add_option("--editor-root", args.editor_root,
                   "Serve frontend from <path>/public/ via app:// scheme "
                   "(mutually exclusive with --host/--port)");
    app.add_option("content-root", args.content_root,
                   "Content directory, or a single .md file to open directly "
                   "(first positional arg); \"-\" or a piped stdin reads the path "
                   "from the first line of stdin, e.g. fd NAME | inb4doc");
    app.add_option("--live-port", args.live_port,
                   "Live preview server port (default: 5000)");
    app.add_option("--favicon", args.favicon, "Window icon path");
    app.add_flag("--disable-gpu", args.disable_gpu,
                 "Disable hardware acceleration");
    app.add_flag("--no-ignore", args.no_ignore,
                 "Do not respect .gitignore files when building file tree");
    app.add_option("--depth", args.depth,
                   "Directory scan depth limit (0 = unlimited)");
    app.add_flag("--debug", args.debug, "Verbose stderr logging");

    app.set_help_flag("--help,-h", "Show this help");

    try
    {
        app.parse(static_cast<int>(argv2.size()), argv2.data());
    }
    catch (const CLI::ParseError &e)
    {
        std::exit(app.exit(e));
    }

    // Piped input names the document: `fd SPECIFIC-DOC | inb4doc`. An explicit
    // "-" waits for the producer as long as it takes; with no argument at all
    // a pipe is only honoured if it speaks within a few seconds, so a launcher
    // that leaves an idle pipe open can never wedge the window.
#ifndef _WIN32
    const bool dash = args.content_root == "-";
    const bool implicit = args.content_root.empty() && args.open_uri.empty() &&
                          args.host.empty() && args.editor_root.empty() &&
                          stdin_is_pipe() && stdin_ready(3000);
    if (dash || implicit)
        args.content_root = first_stdin_line();
#endif

    return args;
}
