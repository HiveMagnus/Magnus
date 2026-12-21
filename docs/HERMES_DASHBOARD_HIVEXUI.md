# Hermes browser access

HiveXUI manages Hermes through the [Magnus API](APP_ARCHITECTURE_HERMES.md).
It does not embed a remote dashboard. The former frame grants, WebSocket relay and
dashboard SSH key are retired. The [fleet gateway](../services/fleet-gateway/README.md)
has a separate restricted identity for interactive terminals.

See [migration steps](../UPGRADING.md#retiring-the-standalone-dashboard) and the
[historical design](https://github.com/HiveMagnus/Magnus/blob/3ea3dd9fad344b1798866416b3e2b50717ddbd50/docs/HERMES_DASHBOARD_HIVEXUI.md).
