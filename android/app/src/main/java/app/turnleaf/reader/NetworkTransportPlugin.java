package app.turnleaf.reader;

import android.content.ContentResolver;
import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkInfo;
import android.os.Build;
import android.provider.Settings;
import android.telephony.TelephonyManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.InetAddress;
import java.util.ArrayList;
import java.util.List;

@CapacitorPlugin(name = "NetworkTransport")
public class NetworkTransportPlugin extends Plugin {
    static final class TransportSnapshot {
        final boolean hasActiveNetwork;
        final boolean hasCapabilities;
        final boolean hasInternetCapability;
        final boolean hasLocalNetworkCapability;
        final boolean validated;
        final boolean notRestricted;
        final boolean notSuspended;
        final boolean hasWifi;
        final boolean hasCellular;
        final boolean hasEthernet;
        final boolean hasBluetooth;
        final boolean hasUsb;
        final boolean wifiRadioEnabled;
        final boolean cellularDataEnabled;
        final boolean airplaneModeOn;
        final boolean networkInfoPresent;
        final boolean networkInfoConnected;
        final boolean hasUsableIpConnectivity;

        TransportSnapshot(
            boolean hasActiveNetwork,
            boolean hasCapabilities,
            boolean hasInternetCapability,
            boolean hasLocalNetworkCapability,
            boolean validated,
            boolean notRestricted,
            boolean notSuspended,
            boolean hasWifi,
            boolean hasCellular,
            boolean hasEthernet,
            boolean hasBluetooth,
            boolean hasUsb,
            boolean wifiRadioEnabled,
            boolean cellularDataEnabled,
            boolean airplaneModeOn,
            boolean networkInfoPresent,
            boolean networkInfoConnected,
            boolean hasUsableIpConnectivity
        ) {
            this.hasActiveNetwork = hasActiveNetwork;
            this.hasCapabilities = hasCapabilities;
            this.hasInternetCapability = hasInternetCapability;
            this.hasLocalNetworkCapability = hasLocalNetworkCapability;
            this.validated = validated;
            this.notRestricted = notRestricted;
            this.notSuspended = notSuspended;
            this.hasWifi = hasWifi;
            this.hasCellular = hasCellular;
            this.hasEthernet = hasEthernet;
            this.hasBluetooth = hasBluetooth;
            this.hasUsb = hasUsb;
            this.wifiRadioEnabled = wifiRadioEnabled;
            this.cellularDataEnabled = cellularDataEnabled;
            this.airplaneModeOn = airplaneModeOn;
            this.networkInfoPresent = networkInfoPresent;
            this.networkInfoConnected = networkInfoConnected;
            this.hasUsableIpConnectivity = hasUsableIpConnectivity;
        }
    }

    static final class ResolvedStatus {
        static final ResolvedStatus DISCONNECTED = new ResolvedStatus(false, "none");

        final boolean connected;
        final String connectionType;

        ResolvedStatus(boolean connected, String connectionType) {
            this.connected = connected;
            this.connectionType = connectionType;
        }
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        Context context = getContext();
        ResolvedStatus resolved =
            context != null ? inspectContextNetworkStatus(context) : ResolvedStatus.DISCONNECTED;
        JSObject payload = new JSObject();
        payload.put("connected", resolved.connected);
        payload.put("connectionType", resolved.connectionType);
        call.resolve(payload);
    }

    @SuppressWarnings("deprecation")
    private static ResolvedStatus inspectContextNetworkStatus(Context context) {
        ConnectivityManager connectivityManager =
            (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (connectivityManager == null) {
            return ResolvedStatus.DISCONNECTED;
        }

        Network activeNetwork = connectivityManager.getActiveNetwork();
        if (activeNetwork == null) {
            return ResolvedStatus.DISCONNECTED;
        }

        NetworkCapabilities capabilities = connectivityManager.getNetworkCapabilities(activeNetwork);
        if (capabilities == null) {
            return ResolvedStatus.DISCONNECTED;
        }

        boolean hasInternet =
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        boolean hasLocalNetwork =
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA &&
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_LOCAL_NETWORK);
        boolean validated =
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
        boolean notRestricted =
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_RESTRICTED);
        boolean notSuspended =
            Build.VERSION.SDK_INT < Build.VERSION_CODES.P ||
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED);

        boolean hasWifi = capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI);
        boolean hasCellular = capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR);
        boolean hasEthernet = capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET);
        boolean hasBluetooth = capabilities.hasTransport(NetworkCapabilities.TRANSPORT_BLUETOOTH);
        boolean hasUsb =
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_USB);

        NetworkInfo networkInfo = connectivityManager.getNetworkInfo(activeNetwork);
        boolean networkInfoPresent = networkInfo != null;
        boolean networkInfoConnected = networkInfo != null && networkInfo.isConnected();

        LinkProperties linkProperties = connectivityManager.getLinkProperties(activeNetwork);
        boolean hasUsableIp = extractUsableIpConnectivity(linkProperties);

        TransportSnapshot snapshot = new TransportSnapshot(
            true,
            true,
            hasInternet,
            hasLocalNetwork,
            validated,
            notRestricted,
            notSuspended,
            hasWifi,
            hasCellular,
            hasEthernet,
            hasBluetooth,
            hasUsb,
            isWifiRadioEnabled(context),
            isCellularDataEnabled(context),
            isAirplaneModeOn(context),
            networkInfoPresent,
            networkInfoConnected,
            hasUsableIp
        );
        return resolveNetworkStatus(snapshot);
    }

    private static boolean extractUsableIpConnectivity(LinkProperties linkProperties) {
        if (linkProperties == null) {
            return false;
        }
        List<LinkAddress> linkAddresses = linkProperties.getLinkAddresses();
        if (linkAddresses == null || linkAddresses.isEmpty()) {
            return false;
        }
        List<InetAddress> addresses = new ArrayList<>(linkAddresses.size());
        for (LinkAddress linkAddress : linkAddresses) {
            if (linkAddress != null && linkAddress.getAddress() != null) {
                addresses.add(linkAddress.getAddress());
            }
        }
        boolean hasRoutes =
            linkProperties.getRoutes() != null && !linkProperties.getRoutes().isEmpty();
        return hasUsableIpConnectivity(addresses, hasRoutes);
    }

    static boolean hasUsableIpConnectivity(Iterable<InetAddress> addresses, boolean hasRoutes) {
        if (!hasRoutes || addresses == null) {
            return false;
        }
        for (InetAddress address : addresses) {
            if (
                address != null &&
                !address.isLoopbackAddress() &&
                !address.isLinkLocalAddress() &&
                !address.isAnyLocalAddress()
            ) {
                return true;
            }
        }
        return false;
    }

    private static boolean isWifiRadioEnabled(Context context) {
        try {
            ContentResolver resolver = context.getContentResolver();
            if (resolver == null) {
                return true;
            }
            return Settings.Global.getInt(resolver, Settings.Global.WIFI_ON, 1) != 0;
        } catch (RuntimeException ignored) {
            return true;
        }
    }

    private static boolean isAirplaneModeOn(Context context) {
        try {
            ContentResolver resolver = context.getContentResolver();
            if (resolver == null) {
                return false;
            }
            return Settings.Global.getInt(resolver, Settings.Global.AIRPLANE_MODE_ON, 0) != 0;
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    private static boolean isCellularDataEnabled(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                TelephonyManager telephonyManager =
                    (TelephonyManager) context.getSystemService(Context.TELEPHONY_SERVICE);
                if (telephonyManager != null) {
                    return telephonyManager.isDataEnabled();
                }
            } catch (SecurityException ignored) {
                // Fall back to Settings.Global when TelephonyManager is restricted.
            } catch (RuntimeException ignored) {
                return true;
            }
        }
        try {
            ContentResolver resolver = context.getContentResolver();
            if (resolver == null) {
                return true;
            }
            return Settings.Global.getInt(resolver, "mobile_data", 1) != 0;
        } catch (RuntimeException ignored) {
            return true;
        }
    }

    static ResolvedStatus resolveNetworkStatus(TransportSnapshot snapshot) {
        if (snapshot == null || !snapshot.hasActiveNetwork || !snapshot.hasCapabilities) {
            return ResolvedStatus.DISCONNECTED;
        }
        if (!snapshot.hasInternetCapability && !snapshot.hasLocalNetworkCapability) {
            return ResolvedStatus.DISCONNECTED;
        }
        if (!snapshot.notRestricted || !snapshot.notSuspended) {
            return ResolvedStatus.DISCONNECTED;
        }

        boolean hasOtherPhysicalTransport =
            snapshot.hasEthernet || snapshot.hasBluetooth || snapshot.hasUsb;
        if (!snapshot.hasWifi && !snapshot.hasCellular && !hasOtherPhysicalTransport) {
            return ResolvedStatus.DISCONNECTED;
        }

        if (snapshot.hasWifi && !snapshot.hasCellular && !hasOtherPhysicalTransport) {
            if (!snapshot.wifiRadioEnabled) {
                return ResolvedStatus.DISCONNECTED;
            }
        }

        if (snapshot.hasCellular && !snapshot.hasWifi && !hasOtherPhysicalTransport) {
            if (!snapshot.cellularDataEnabled || snapshot.airplaneModeOn) {
                return ResolvedStatus.DISCONNECTED;
            }
        }

        if (snapshot.networkInfoPresent && !snapshot.networkInfoConnected) {
            return ResolvedStatus.DISCONNECTED;
        }

        if (!snapshot.hasUsableIpConnectivity) {
            return ResolvedStatus.DISCONNECTED;
        }

        boolean connected = snapshot.hasInternetCapability && snapshot.validated;
        String connectionType;
        if (snapshot.hasWifi) {
            connectionType = "wifi";
        } else if (snapshot.hasCellular) {
            connectionType = "cellular";
        } else {
            connectionType = "unknown";
        }
        return new ResolvedStatus(connected, connectionType);
    }
}
