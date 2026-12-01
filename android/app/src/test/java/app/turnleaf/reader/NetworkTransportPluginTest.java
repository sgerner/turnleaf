package app.turnleaf.reader;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import app.turnleaf.reader.NetworkTransportPlugin.ResolvedStatus;
import app.turnleaf.reader.NetworkTransportPlugin.TransportSnapshot;
import java.net.InetAddress;
import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;

public class NetworkTransportPluginTest {
    private static TransportSnapshot wifiSnapshot(
        boolean validated,
        boolean wifiRadioEnabled,
        boolean airplaneModeOn,
        boolean networkInfoConnected,
        boolean hasUsableIpConnectivity
    ) {
        return new TransportSnapshot(
            true,
            true,
            true,
            false,
            validated,
            true,
            true,
            true,
            false,
            false,
            false,
            false,
            wifiRadioEnabled,
            false,
            airplaneModeOn,
            true,
            networkInfoConnected,
            hasUsableIpConnectivity
        );
    }

    private static TransportSnapshot cellularSnapshot(
        boolean hasInternetCapability,
        boolean validated,
        boolean notSuspended,
        boolean cellularDataEnabled,
        boolean airplaneModeOn,
        boolean networkInfoConnected,
        boolean hasUsableIpConnectivity
    ) {
        return new TransportSnapshot(
            true,
            true,
            hasInternetCapability,
            false,
            validated,
            true,
            notSuspended,
            false,
            true,
            false,
            false,
            false,
            false,
            cellularDataEnabled,
            airplaneModeOn,
            true,
            networkInfoConnected,
            hasUsableIpConnectivity
        );
    }

    @Test
    public void preservesUnvalidatedLanAndCaptivePortalWifiWithUsableIpConnectivity() {
        ResolvedStatus unvalidatedWifi =
            NetworkTransportPlugin.resolveNetworkStatus(wifiSnapshot(false, true, false, true, true));
        assertFalse(unvalidatedWifi.connected);
        assertEquals("wifi", unvalidatedWifi.connectionType);

        ResolvedStatus airplaneWifi =
            NetworkTransportPlugin.resolveNetworkStatus(wifiSnapshot(false, true, true, true, true));
        assertFalse(airplaneWifi.connected);
        assertEquals("wifi", airplaneWifi.connectionType);

        ResolvedStatus localOnlyWifi = NetworkTransportPlugin.resolveNetworkStatus(
            new TransportSnapshot(
                true,
                true,
                false,
                true,
                false,
                true,
                true,
                true,
                false,
                false,
                false,
                false,
                true,
                false,
                false,
                true,
                true,
                true
            )
        );
        assertFalse(localOnlyWifi.connected);
        assertEquals("wifi", localOnlyWifi.connectionType);
    }

    @Test
    public void rejectsTearingDownOrRadioDisabledWifiAndCellularNetworks() {
        ResolvedStatus disabledWifi =
            NetworkTransportPlugin.resolveNetworkStatus(wifiSnapshot(true, false, false, true, true));
        assertFalse(disabledWifi.connected);
        assertEquals("none", disabledWifi.connectionType);

        ResolvedStatus disconnectingWifi =
            NetworkTransportPlugin.resolveNetworkStatus(wifiSnapshot(true, true, false, false, true));
        assertFalse(disconnectingWifi.connected);
        assertEquals("none", disconnectingWifi.connectionType);

        ResolvedStatus disabledCellular = NetworkTransportPlugin.resolveNetworkStatus(
            cellularSnapshot(true, true, true, false, false, true, true)
        );
        assertFalse(disabledCellular.connected);
        assertEquals("none", disabledCellular.connectionType);

        ResolvedStatus airplaneCellular = NetworkTransportPlugin.resolveNetworkStatus(
            cellularSnapshot(true, false, true, true, true, true, true)
        );
        assertFalse(airplaneCellular.connected);
        assertEquals("none", airplaneCellular.connectionType);
    }

    @Test
    public void rejectsNonInternetSuspendedRestrictedAndPhysicallessVpnNetworks() {
        ResolvedStatus imsOnlyCellular = NetworkTransportPlugin.resolveNetworkStatus(
            cellularSnapshot(false, false, true, true, false, true, true)
        );
        assertFalse(imsOnlyCellular.connected);
        assertEquals("none", imsOnlyCellular.connectionType);

        ResolvedStatus suspendedCellular = NetworkTransportPlugin.resolveNetworkStatus(
            cellularSnapshot(true, false, false, true, false, true, true)
        );
        assertFalse(suspendedCellular.connected);
        assertEquals("none", suspendedCellular.connectionType);

        ResolvedStatus standaloneVpn = NetworkTransportPlugin.resolveNetworkStatus(
            new TransportSnapshot(
                true,
                true,
                true,
                false,
                false,
                true,
                true,
                false,
                false,
                false,
                false,
                false,
                false,
                false,
                false,
                true,
                true,
                true
            )
        );
        assertFalse(standaloneVpn.connected);
        assertEquals("none", standaloneVpn.connectionType);

        ResolvedStatus ethernet = NetworkTransportPlugin.resolveNetworkStatus(
            new TransportSnapshot(
                true,
                true,
                true,
                false,
                true,
                true,
                true,
                false,
                false,
                true,
                false,
                false,
                false,
                false,
                false,
                false,
                false,
                true
            )
        );
        assertTrue(ethernet.connected);
        assertEquals("unknown", ethernet.connectionType);
    }

    @Test
    public void requiresNonLoopbackNonLinkLocalIpAddressAndRoutes() throws Exception {
        assertFalse(
            NetworkTransportPlugin.hasUsableIpConnectivity(
                Collections.singletonList(InetAddress.getByName("127.0.0.1")),
                true
            )
        );
        assertFalse(
            NetworkTransportPlugin.hasUsableIpConnectivity(
                Collections.singletonList(InetAddress.getByName("::1")),
                true
            )
        );
        assertFalse(
            NetworkTransportPlugin.hasUsableIpConnectivity(
                Arrays.asList(
                    InetAddress.getByName("169.254.10.20"),
                    InetAddress.getByName("fe80::1"),
                    InetAddress.getByName("0.0.0.0")
                ),
                true
            )
        );
        assertFalse(
            NetworkTransportPlugin.hasUsableIpConnectivity(
                Collections.singletonList(InetAddress.getByName("10.0.2.15")),
                false
            )
        );
        assertTrue(
            NetworkTransportPlugin.hasUsableIpConnectivity(
                Arrays.asList(
                    InetAddress.getByName("fe80::1"),
                    InetAddress.getByName("10.0.2.15")
                ),
                true
            )
        );
        assertTrue(
            NetworkTransportPlugin.hasUsableIpConnectivity(
                Collections.singletonList(InetAddress.getByName("2001:db8::42")),
                true
            )
        );
    }
}
