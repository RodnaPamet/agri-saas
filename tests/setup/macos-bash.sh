# What macOS's own bash and date lack, for the scripts tests start (#3780).
#
# Loaded through BASH_ENV, on macOS only (jest.setup.js). The scripts it serves
# run on an Ubuntu runner and are written for it: bash 4's `mapfile`, coreutils'
# `timeout`, GNU `date -d`. A script a person runs on a Mac must NOT lean on
# this file: write it portably, and start it in its test with BASH_ENV: ''.

if ! type mapfile >/dev/null 2>&1; then
    # Only the form in use here: mapfile -t NAME
    mapfile() {
        [ "$1" = '-t' ] && shift
        local _line
        eval "$1=()"
        while IFS= read -r _line || [ -n "$_line" ]; do
            eval "$1+=(\"\$_line\")"
        done
    }
fi

if ! type timeout >/dev/null 2>&1; then
    # No deadline: the commands behind it are stubs that answer at once.
    timeout() {
        shift
        "$@"
    }
fi

# Only the form in use here: date -u -d <ISO date or timestamp> +FORMAT
date() {
    if [ "$1" = '-u' ] && [ "$2" = '-d' ]; then
        case "$3" in
            *T*) command date -j -u -f '%Y-%m-%dT%H:%M:%SZ' "$3" "$4" ;;
            *) command date -j -u -f '%Y-%m-%d %H:%M:%S' "$3 00:00:00" "$4" ;;
        esac
    else
        command date "$@"
    fi
}
