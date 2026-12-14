Name:           ras-agent
Version:        1.0.0
Release:        1%{?dist}
Summary:        Remote Administration System client agent for RHEL 7.9

License:        Internal
Source0:        ras-agent-%{version}.tar.gz

BuildArch:      x86_64
Requires(pre):  shadow-utils
Requires:       systemd

%description
Lightweight Go agent that connects outbound to the Remote Administration System
central server, sends periodic heartbeats, and executes validated commands.

%prep
%setup -q

%install
rm -rf %{buildroot}
install -D -m 0755 ras-agent %{buildroot}/usr/local/bin/ras-agent
install -D -m 0644 ras-agent.service %{buildroot}/etc/systemd/system/ras-agent.service
install -d -m 0750 %{buildroot}/etc/ras-agent
cat << 'EOF' > %{buildroot}/etc/ras-agent/agent.env
RAS_SERVER_URL=ws://127.0.0.1:8000/ws/agent
RAS_AGENT_TOKEN=change-me-lan-token
EOF
chmod 0600 %{buildroot}/etc/ras-agent/agent.env

%pre
getent group ras-agent >/dev/null || groupadd -r ras-agent
getent passwd ras-agent >/dev/null || useradd -r -g ras-agent -s /sbin/nologin -d /nonexistent ras-agent

%post
%systemd_post ras-agent.service

%preun
%systemd_preun ras-agent.service

%postun
%systemd_postun_with_restart ras-agent.service

%files
/usr/local/bin/ras-agent
/etc/systemd/system/ras-agent.service
%dir %attr(0750, root, ras-agent) /etc/ras-agent
%config(noreplace) %attr(0640, root, ras-agent) /etc/ras-agent/agent.env
