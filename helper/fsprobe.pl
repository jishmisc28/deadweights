#!/usr/bin/perl
# Tiny syscall shim for the few things Node cannot do: strict clonefile(2),
# "bytes only this file holds", and extended attributes. perl ships with macOS
# and is present on nearly every Linux development machine.
#
#   fsprobe.pl private            NUL-separated paths on stdin -> "ok <bytes> <flags>" | "err <why>"
#   fsprobe.pl clone SRC DST      copy-on-write clone or failure, never a byte copy
#   fsprobe.pl same A B           succeed only if both have equal extended attributes
#   fsprobe.pl xattrs FROM TO     make TO's extended attributes equal FROM's, then verify
#
# The getattrlist(ATTR_CMNEXT_PRIVATESIZE) approach follows theGlenn/modelfs
# (Apache-2.0 OR MIT). See NOTICE.md.
use strict;
use warnings;
no warnings 'deprecated';
use Fcntl qw(O_RDONLY);

my $mac = $^O eq 'darwin';
my $arch = '';
unless ($mac) { require POSIX; $arch = (POSIX::uname())[4]; }
my %nr = $mac
  ? (clonefileat => 462, getattrlist => 220, get => 234, set => 236, remove => 238, list => 240)
  : $arch eq 'x86_64'  ? (set => 189, get => 192, list => 195, remove => 198)
  : $arch eq 'aarch64' ? (set => 6, get => 9, list => 12, remove => 15)
  : ();
use constant XATTR_NOFOLLOW => 1;

sub private_mac {
  my ($path) = @_;
  my $req = pack('SSLLLLL', 5, 0, 0x80000000, 0, 0, 0, 0x8);
  my $buf = "\0" x 32;
  my $rc = syscall($nr{getattrlist}, $path, $req, $buf, 32, 0x20 | 0x1);
  return "err $!" if $rc != 0;
  my ($len, $c, $v, $d, $f, $fork) = unpack('LLLLLL', $buf);
  return 'err filesystem reports no private size' if $len < 32 || !($fork & 0x8);
  my $size = unpack('q', substr($buf, 24, 8));
  return 'err negative size' if $size < 0;
  return "ok $size -";
}

sub private_linux {
  my ($path) = @_;
  sysopen(my $fh, $path, O_RDONLY | 0400000) or return "err $!"; # O_NOFOLLOW on x86; harmless elsewhere
  my ($start, $private, $encoded, $last) = (0, 0, 0, 0);
  my $max = 512;
  while (!$last) {
    my $buf = pack('QQLLLL', $start, ~0 - $start, 1, 0, $max, 0) . ("\0" x (56 * $max));
    ioctl($fh, 0xC020660B, $buf) or return "err $!";
    my $n = (unpack('QQLLLL', $buf))[3];
    last if $n == 0;
    for my $i (0 .. $n - 1) {
      my ($log, $phys, $len, $r1, $r2, $flags) = unpack('QQQQQL', substr($buf, 32 + 56 * $i, 56));
      $private += $len unless $flags & 0x2000;      # FIEMAP_EXTENT_SHARED
      $encoded = 1 if $flags & 0x8;                 # compressed: length is not disk usage
      $last = 1 if $flags & 0x1;
      $start = $log + $len;
    }
  }
  return "ok $private " . ($encoded ? 'encoded' : '-');
}

sub xlist {
  my ($p) = @_;
  my $buf = "\0" x 65536;
  my $n = $mac ? syscall($nr{list}, $p, $buf, 65536, XATTR_NOFOLLOW) : syscall($nr{list}, $p, $buf, 65536);
  die "listxattr: $!\n" if $n < 0;
  return $n ? split(/\0/, substr($buf, 0, $n)) : ();
}
sub xget {
  my ($p, $name) = @_;
  my $buf = "\0" x 1048576;
  my $n = $mac ? syscall($nr{get}, $p, $name, $buf, 1048576, 0, XATTR_NOFOLLOW)
               : syscall($nr{get}, $p, $name, $buf, 1048576);
  die "getxattr $name: $!\n" if $n < 0;
  return substr($buf, 0, $n);
}
# macOS owns com.apple.provenance: it is stamped on every new file and cannot be set or removed.
sub xall { my ($p) = @_; my %h; $h{$_} = xget($p, $_) for grep { $_ ne 'com.apple.provenance' } xlist($p); return \%h; }

sub flat { my ($h) = @_; return join("\0", map { "$_=$h->{$_}" } sort keys %$h); }

my $cmd = shift(@ARGV) // '';
if ($cmd eq 'private') {
  local $/ = "\0";
  binmode STDIN;
  while (my $path = <STDIN>) {
    chomp $path;
    print +($mac ? private_mac($path) : private_linux($path)), "\n";
  }
} elsif ($cmd eq 'clone') {
  my ($src, $dst) = @ARGV;
  die "clone: exists\n" if -e $dst || -l $dst;
  if ($mac) {
    my $rc = syscall($nr{clonefileat}, -2, $src, -2, $dst, 1);
    die "clonefile: $!\n" if $rc != 0;
  } else { die "clone: use node on linux\n"; }
} elsif ($cmd eq 'xattrs') {
  my ($from, $to) = @ARGV;
  die "xattrs: unsupported architecture $arch\n" unless %nr;
  my ($want, $have) = (xall($from), xall($to));
  for my $k (keys %$have) {
    next if exists $want->{$k};
    my $rc = $mac ? syscall($nr{remove}, $to, $k, XATTR_NOFOLLOW) : syscall($nr{remove}, $to, $k);
    die "removexattr $k: $!\n" if $rc != 0;
  }
  for my $k (keys %$want) {
    next if exists $have->{$k} && $have->{$k} eq $want->{$k};
    my $v = $want->{$k};
    my $rc = $mac ? syscall($nr{set}, $to, $k, $v, length($v), 0, XATTR_NOFOLLOW)
                  : syscall($nr{set}, $to, $k, $v, length($v), 0);
    die "setxattr $k: $!\n" if $rc != 0;
  }
  $have = xall($to);
  die "xattrs differ after copy\n" unless flat($have) eq flat($want);
} elsif ($cmd eq 'same') {
  die "unsupported architecture $arch\n" unless %nr;
  die "differ\n" unless flat(xall($ARGV[0])) eq flat(xall($ARGV[1]));
} else { die "usage: fsprobe.pl private|clone|xattrs|same\n"; }
