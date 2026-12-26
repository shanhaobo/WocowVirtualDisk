using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Management;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

[assembly: AssemblyTitle("WocowVirtualDisk Helper")]
[assembly: AssemblyDescription("WocowVirtualDisk Native Disk Management Helper")]
[assembly: AssemblyProduct("WocowVirtualDisk")]
[assembly: AssemblyCompany("Wocow")]
[assembly: AssemblyVersion("1.2.2.0")]
[assembly: AssemblyFileVersion("1.2.2.0")]

namespace WocowVirtualDisk {
    internal static class VirtDiskNative {
        private static readonly Guid VendorMicrosoft = new Guid("EC984AEC-A0F9-47e9-901F-71415A66345B");

        [StructLayout(LayoutKind.Sequential)]
        private struct VIRTUAL_STORAGE_TYPE {
            public uint DeviceId;
            public Guid VendorId;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct CREATE_VIRTUAL_DISK_PARAMETERS_V2 {
            public Guid UniqueId;
            public ulong MaximumSize;
            public uint BlockSizeInBytes;
            public uint SectorSizeInBytes;
            public uint PhysicalSectorSizeInBytes;
            [MarshalAs(UnmanagedType.LPWStr)] public string ParentPath;
            [MarshalAs(UnmanagedType.LPWStr)] public string SourcePath;
            public uint OpenFlags;
            public VIRTUAL_STORAGE_TYPE ParentVirtualStorageType;
            public VIRTUAL_STORAGE_TYPE SourceVirtualStorageType;
            public Guid ResiliencyGuid;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct CREATE_VIRTUAL_DISK_PARAMETERS {
            public int Version;
            public CREATE_VIRTUAL_DISK_PARAMETERS_V2 Version2;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct OPEN_VIRTUAL_DISK_PARAMETERS_V2 {
            [MarshalAs(UnmanagedType.Bool)] public bool GetInfoOnly;
            [MarshalAs(UnmanagedType.Bool)] public bool ReadOnly;
            public Guid ResiliencyGuid;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct OPEN_VIRTUAL_DISK_PARAMETERS {
            public int Version;
            public OPEN_VIRTUAL_DISK_PARAMETERS_V2 Version2;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct EXPAND_VIRTUAL_DISK_PARAMETERS {
            public int Version;
            public ulong NewSize;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct COMPACT_VIRTUAL_DISK_PARAMETERS {
            public int Version;
            public uint Reserved;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct GET_VIRTUAL_DISK_INFO_SIZE_STRUCT {
            public int Version;
            public ulong VirtualSize;
            public ulong PhysicalSize;
            public uint BlockSize;
            public uint SectorSize;
        }

        [StructLayout(LayoutKind.Explicit, Size = 16)]
        private struct GET_VIRTUAL_DISK_INFO_SUBTYPE_STRUCT {
            [FieldOffset(0)] public int Version;
            [FieldOffset(8)] public uint ProviderSubtype;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct VIRTUAL_DISK_PROGRESS {
            public uint OperationStatus;
            public ulong CurrentValue;
            public ulong CompletionValue;
        }

        [DllImport("virtdisk.dll", CharSet = CharSet.Unicode)]
        private static extern uint CreateVirtualDisk(
            ref VIRTUAL_STORAGE_TYPE VirtualStorageType,
            string Path,
            uint VirtualDiskAccessMask,
            IntPtr SecurityDescriptor,
            uint Flags,
            uint ProviderSpecificFlags,
            ref CREATE_VIRTUAL_DISK_PARAMETERS Parameters,
            IntPtr Overlapped,
            out IntPtr Handle);

        [DllImport("virtdisk.dll", CharSet = CharSet.Unicode)]
        private static extern uint OpenVirtualDisk(
            ref VIRTUAL_STORAGE_TYPE VirtualStorageType,
            string Path,
            uint VirtualDiskAccessMask,
            uint Flags,
            ref OPEN_VIRTUAL_DISK_PARAMETERS Parameters,
            out IntPtr Handle);

        [DllImport("virtdisk.dll")]
        private static extern uint ExpandVirtualDisk(
            IntPtr VirtualDiskHandle,
            uint Flags,
            ref EXPAND_VIRTUAL_DISK_PARAMETERS Parameters,
            IntPtr Overlapped);

        [DllImport("virtdisk.dll")]
        private static extern uint CompactVirtualDisk(
            IntPtr VirtualDiskHandle,
            uint Flags,
            ref COMPACT_VIRTUAL_DISK_PARAMETERS Parameters,
            IntPtr Overlapped);

        [DllImport("virtdisk.dll")]
        private static extern uint GetVirtualDiskInformation(
            IntPtr VirtualDiskHandle,
            ref uint VirtualDiskInfoSize,
            ref GET_VIRTUAL_DISK_INFO_SIZE_STRUCT VirtualDiskInfo,
            out uint SizeUsed);

        [DllImport("virtdisk.dll")]
        private static extern uint GetVirtualDiskInformation(
            IntPtr VirtualDiskHandle,
            ref uint VirtualDiskInfoSize,
            ref GET_VIRTUAL_DISK_INFO_SUBTYPE_STRUCT VirtualDiskInfo,
            out uint SizeUsed);

        [DllImport("virtdisk.dll")]
        private static extern uint GetVirtualDiskOperationProgress(
            IntPtr VirtualDiskHandle,
            IntPtr Overlapped,
            out VIRTUAL_DISK_PROGRESS Progress);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CancelIoEx(IntPtr hFile, IntPtr lpOverlapped);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private static uint DeviceIdForPath(string path) {
            return path.EndsWith(".vhd", StringComparison.OrdinalIgnoreCase) ? 2u : 3u;
        }

        private static void ThrowIfErr(uint err, string op) {
            if (err != 0) {
                var ex = new Win32Exception((int)err);
                throw new Exception(string.Format("{0} failed (Win32={1}): {2}", op, err, ex.Message));
            }
        }

        public static void Create(
            string path,
            ulong sizeBytes,
            bool isFixed,
            uint blockSizeBytes,
            Action<double, ulong> onProgress,
            Func<bool> isCancelled) {
            var st = new VIRTUAL_STORAGE_TYPE { DeviceId = DeviceIdForPath(path), VendorId = VendorMicrosoft };
            var p = new CREATE_VIRTUAL_DISK_PARAMETERS {
                Version = 2,
                Version2 = new CREATE_VIRTUAL_DISK_PARAMETERS_V2 {
                    MaximumSize = sizeBytes,
                    BlockSizeInBytes = blockSizeBytes,
                    SectorSizeInBytes = 0,
                    PhysicalSectorSizeInBytes = 0
                }
            };
            uint flags = isFixed ? 1u : 0u;

            using (var evt = new ManualResetEvent(false)) {
                int ovSize = Marshal.SizeOf(typeof(NativeOverlapped));
                IntPtr ovPtr = Marshal.AllocHGlobal(ovSize);
                try {
                    var ov = new NativeOverlapped { EventHandle = evt.SafeWaitHandle.DangerousGetHandle() };
                    Marshal.StructureToPtr(ov, ovPtr, false);

                    IntPtr handle;
                    uint err = CreateVirtualDisk(ref st, path, 0u, IntPtr.Zero, flags, 0u, ref p, ovPtr, out handle);
                    if (err != 0u && err != 997u) {
                        ThrowIfErr(err, "CreateVirtualDisk");
                    }

                    bool cancelled = false;
                    try {
                        while (err == 997u) {
                            if (isCancelled != null && isCancelled()) {
                                cancelled = true;
                                CancelIoEx(handle, ovPtr);
                                evt.WaitOne(5000);
                                break;
                            }

                            VIRTUAL_DISK_PROGRESS prog;
                            uint pe = GetVirtualDiskOperationProgress(handle, ovPtr, out prog);
                            if (pe == 0u) {
                                if (prog.OperationStatus != 997u) {
                                    if (prog.OperationStatus != 0u) {
                                        ThrowIfErr(prog.OperationStatus, "CreateVirtualDisk");
                                    }
                                    if (onProgress != null) onProgress(1.0, sizeBytes);
                                    break;
                                }
                                double ratio = prog.CompletionValue > 0UL
                                    ? Math.Min(1.0, (double)prog.CurrentValue / (double)prog.CompletionValue)
                                    : 0.0;
                                ulong written = (ulong)(ratio * (double)sizeBytes);
                                if (onProgress != null) onProgress(ratio, written);
                            }

                            if (evt.WaitOne(250)) {
                                uint peFinal = GetVirtualDiskOperationProgress(handle, ovPtr, out prog);
                                if (peFinal == 0u && prog.OperationStatus != 0u && prog.OperationStatus != 997u) {
                                    ThrowIfErr(prog.OperationStatus, "CreateVirtualDisk");
                                }
                                if (onProgress != null) onProgress(1.0, sizeBytes);
                                break;
                            }
                        }
                    } finally {
                        CloseHandle(handle);
                    }

                    if (cancelled) {
                        try { if (File.Exists(path)) File.Delete(path); } catch {}
                        throw new Exception("Operation cancelled by user.");
                    }
                    if (err == 0u && onProgress != null) {
                        onProgress(1.0, sizeBytes);
                    }
                } finally {
                    Marshal.FreeHGlobal(ovPtr);
                }
            }
        }

        public static void CloneConvert(string srcPath, string dstPath, bool isFixed) {
            var dstType = new VIRTUAL_STORAGE_TYPE { DeviceId = DeviceIdForPath(dstPath), VendorId = VendorMicrosoft };
            var srcType = new VIRTUAL_STORAGE_TYPE { DeviceId = DeviceIdForPath(srcPath), VendorId = VendorMicrosoft };
            var p = new CREATE_VIRTUAL_DISK_PARAMETERS {
                Version = 2,
                Version2 = new CREATE_VIRTUAL_DISK_PARAMETERS_V2 {
                    SourcePath = srcPath,
                    SourceVirtualStorageType = srcType
                }
            };
            IntPtr handle;
            uint flags = isFixed ? 1u : 0u;
            uint err = CreateVirtualDisk(ref dstType, dstPath, 0u, IntPtr.Zero, flags, 0u, ref p, IntPtr.Zero, out handle);
            ThrowIfErr(err, "CloneConvert");
            CloseHandle(handle);
        }

        public static void Expand(string path, ulong newSizeBytes) {
            var st = new VIRTUAL_STORAGE_TYPE { DeviceId = DeviceIdForPath(path), VendorId = VendorMicrosoft };
            var op = new OPEN_VIRTUAL_DISK_PARAMETERS {
                Version = 2,
                Version2 = new OPEN_VIRTUAL_DISK_PARAMETERS_V2 { GetInfoOnly = false, ReadOnly = false }
            };
            IntPtr handle;
            uint err = OpenVirtualDisk(ref st, path, 0u, 0u, ref op, out handle);
            ThrowIfErr(err, "OpenVirtualDisk");
            try {
                var ep = new EXPAND_VIRTUAL_DISK_PARAMETERS { Version = 1, NewSize = newSizeBytes };
                err = ExpandVirtualDisk(handle, 0u, ref ep, IntPtr.Zero);
                ThrowIfErr(err, "ExpandVirtualDisk");
            } finally {
                CloseHandle(handle);
            }
        }

        public static void Compact(string path) {
            var st = new VIRTUAL_STORAGE_TYPE { DeviceId = DeviceIdForPath(path), VendorId = VendorMicrosoft };
            var op = new OPEN_VIRTUAL_DISK_PARAMETERS {
                Version = 2,
                Version2 = new OPEN_VIRTUAL_DISK_PARAMETERS_V2 { GetInfoOnly = false, ReadOnly = false }
            };
            IntPtr handle;
            uint err = OpenVirtualDisk(ref st, path, 0u, 0u, ref op, out handle);
            ThrowIfErr(err, "OpenVirtualDisk");
            try {
                var cp = new COMPACT_VIRTUAL_DISK_PARAMETERS { Version = 1, Reserved = 0 };
                err = CompactVirtualDisk(handle, 0u, ref cp, IntPtr.Zero);
                ThrowIfErr(err, "CompactVirtualDisk");
            } finally {
                CloseHandle(handle);
            }
        }

        public class VhdInfo {
            public ulong VirtualSize;
            public ulong PhysicalSize;
            public uint BlockSize;
            public string VhdType;
        }

        public static VhdInfo GetInfo(string path) {
            var st = new VIRTUAL_STORAGE_TYPE { DeviceId = DeviceIdForPath(path), VendorId = VendorMicrosoft };
            var op = new OPEN_VIRTUAL_DISK_PARAMETERS {
                Version = 2,
                Version2 = new OPEN_VIRTUAL_DISK_PARAMETERS_V2 { GetInfoOnly = true, ReadOnly = true }
            };
            IntPtr handle;
            uint err = OpenVirtualDisk(ref st, path, 0u, 0u, ref op, out handle);
            ThrowIfErr(err, "OpenVirtualDisk(Info)");
            try {
                var szInfo = new GET_VIRTUAL_DISK_INFO_SIZE_STRUCT { Version = 1 };
                uint szSize = (uint)Marshal.SizeOf(typeof(GET_VIRTUAL_DISK_INFO_SIZE_STRUCT));
                uint used;
                err = GetVirtualDiskInformation(handle, ref szSize, ref szInfo, out used);
                ThrowIfErr(err, "GetVirtualDiskInformation");

                string vhdType = "Unknown";
                var subInfo = new GET_VIRTUAL_DISK_INFO_SUBTYPE_STRUCT { Version = 6 };
                uint subSize = (uint)Marshal.SizeOf(typeof(GET_VIRTUAL_DISK_INFO_SUBTYPE_STRUCT));
                if (GetVirtualDiskInformation(handle, ref subSize, ref subInfo, out used) == 0) {
                    if (subInfo.ProviderSubtype == 2) vhdType = "Fixed";
                    else if (subInfo.ProviderSubtype == 3) vhdType = "Dynamic";
                    else if (subInfo.ProviderSubtype == 4) vhdType = "Differencing";
                }
                if (vhdType == "Unknown") {
                    vhdType = (szInfo.BlockSize == 0 && szInfo.PhysicalSize >= szInfo.VirtualSize) ? "Fixed" : "Dynamic";
                }
                return new VhdInfo {
                    VirtualSize = szInfo.VirtualSize,
                    PhysicalSize = szInfo.PhysicalSize,
                    BlockSize = szInfo.BlockSize,
                    VhdType = vhdType
                };
            } finally {
                CloseHandle(handle);
            }
        }
    }

    internal static class DiskEngine {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool SetVolumeMountPoint(string lpszVolumeMountPoint, string lpszVolumeName);

        private const string StorageNs = @"\\.\root\Microsoft\Windows\Storage";
        private const string CimNs = @"\\.\root\cimv2";
        private static readonly DateTime UnixEpoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        private static readonly Regex VolumeGuidRegex = new Regex(@"^\\\\\?\\Volume\{[0-9a-fA-F\-]+\}\\?$", RegexOptions.Compiled);
        private static readonly Regex DriveRootRegex = new Regex(@"^[A-Za-z]:\\?$", RegexOptions.Compiled);
        private static readonly Regex PhysicalDriveRegex = new Regex(@"PhysicalDrive(\d+)$", RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static string NormPath(string p) {
            if (string.IsNullOrWhiteSpace(p)) return "";
            return p.Trim().Replace('/', '\\').TrimEnd('\\');
        }

        private static string FormatFromPath(string p) {
            string ext = Path.GetExtension(p).ToLowerInvariant();
            if (ext == ".vhdx") return "vhdx";
            if (ext == ".vhd") return "vhd";
            if (ext == ".iso") return "iso";
            return "";
        }

        private static uint StorageTypeFromFormat(string fmt) {
            if (fmt == "iso") return 1u;
            if (fmt == "vhd") return 2u;
            if (fmt == "vhdx") return 3u;
            return 0u;
        }

        private static long ToUnixMs(DateTime utc) {
            return (long)(utc.ToUniversalTime() - UnixEpoch).TotalMilliseconds;
        }

        private static string GetStr(IDictionary<string, object> d, string key) {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return "";
            return Convert.ToString(d[key]);
        }

        private static bool GetBool(IDictionary<string, object> d, string key, bool defVal) {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return defVal;
            try { return Convert.ToBoolean(d[key]); } catch { return defVal; }
        }

        private static double GetDouble(IDictionary<string, object> d, string key, double defVal) {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return defVal;
            try { return Convert.ToDouble(d[key]); } catch { return defVal; }
        }

        private static int GetInt(IDictionary<string, object> d, string key, int defVal) {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return defVal;
            try { return Convert.ToInt32(d[key]); } catch { return defVal; }
        }

        private static ManagementObject GetDiskImageWmi(string fullPath, string fmt) {
            uint st = StorageTypeFromFormat(fmt);
            string escaped = fullPath.Replace("\\", "\\\\").Replace("\"", "\\\"");
            string path = string.Format("{0}:MSFT_DiskImage.ImagePath=\"{1}\",StorageType={2}", StorageNs, escaped, st);
            var obj = new ManagementObject(path);
            obj.Get();
            return obj;
        }

        private static ManagementObject GetDiskByNumber(int diskNum) {
            var scope = new ManagementScope(StorageNs);
            var q = new ObjectQuery(string.Format("SELECT * FROM MSFT_Disk WHERE Number = {0}", diskNum));
            using (var searcher = new ManagementObjectSearcher(scope, q)) {
                foreach (ManagementObject m in searcher.Get()) return m;
            }
            return null;
        }

        private static List<ManagementObject> GetDataPartitions(int diskNum) {
            var list = new List<ManagementObject>();
            var scope = new ManagementScope(StorageNs);
            var q = new ObjectQuery(string.Format("SELECT * FROM MSFT_Partition WHERE DiskNumber = {0}", diskNum));
            using (var searcher = new ManagementObjectSearcher(scope, q)) {
                foreach (ManagementObject p in searcher.Get()) {
                    ulong sz = p["Size"] != null ? Convert.ToUInt64(p["Size"]) : 0UL;
                    if (sz == 0UL) continue;
                    string gptType = p["GptType"] != null ? Convert.ToString(p["GptType"]).ToLowerInvariant() : "";
                    // Skip Microsoft Reserved (e3c9e316), EFI System (c12a7328), Recovery (de94bba4)
                    if (gptType.Contains("e3c9e316") || gptType.Contains("c12a7328") || gptType.Contains("de94bba4")) continue;
                    list.Add(p);
                }
            }
            return list;
        }

        private static ManagementObject GetVolumeForPartition(ManagementObject partition) {
            try {
                foreach (ManagementObject v in partition.GetRelated("MSFT_Volume")) {
                    return v;
                }
            } catch {}
            return null;
        }

        private static string ExtractDriveLetter(ManagementObject partition, ManagementObject vol) {
            if (partition != null && partition["DriveLetter"] != null) {
                char c = Convert.ToChar(partition["DriveLetter"]);
                if (c >= 'A' && c <= 'Z') return c.ToString();
                if (c >= 'a' && c <= 'z') return char.ToUpperInvariant(c).ToString();
            }
            if (vol != null && vol["DriveLetter"] != null) {
                char c = Convert.ToChar(vol["DriveLetter"]);
                if (c >= 'A' && c <= 'Z') return c.ToString();
                if (c >= 'a' && c <= 'z') return char.ToUpperInvariant(c).ToString();
            }
            return null;
        }

        private static List<string> GetAvailableDriveLetters() {
            var used = new HashSet<char>();
            foreach (var d in DriveInfo.GetDrives()) {
                if (!string.IsNullOrEmpty(d.Name)) used.Add(char.ToUpperInvariant(d.Name[0]));
            }
            try {
                var scope = new ManagementScope(StorageNs);
                using (var s = new ManagementObjectSearcher(scope, new ObjectQuery("SELECT DriveLetter FROM MSFT_Partition"))) {
                    foreach (ManagementObject p in s.Get()) {
                        if (p["DriveLetter"] != null) {
                            char c = char.ToUpperInvariant(Convert.ToChar(p["DriveLetter"]));
                            if (c >= 'A' && c <= 'Z') used.Add(c);
                        }
                    }
                }
            } catch {}
            var free = new List<string>();
            for (char c = 'D'; c <= 'Z'; c++) {
                if (!used.Contains(c)) free.Add(c.ToString());
            }
            return free;
        }

        private static List<Dictionary<string, object>> GetVolumeObjectsForDisk(int diskNum) {
            var vols = new List<Dictionary<string, object>>();
            try {
                var parts = GetDataPartitions(diskNum);
                foreach (var p in parts) {
                    var vol = GetVolumeForPartition(p);
                    string driveLetter = ExtractDriveLetter(p, vol);
                    var mountPaths = new List<string>();
                    string guidPath = null;

                    var accessPaths = p["AccessPaths"] as string[];
                    if (accessPaths != null) {
                        foreach (string ap in accessPaths) {
                            if (string.IsNullOrWhiteSpace(ap)) continue;
                            if (VolumeGuidRegex.IsMatch(ap)) {
                                if (guidPath == null) guidPath = ap;
                            } else if (Regex.IsMatch(ap, @"^[A-Za-z]:\\$")) {
                                if (driveLetter == null) driveLetter = char.ToUpperInvariant(ap[0]).ToString();
                            } else {
                                mountPaths.Add(ap.TrimEnd('\\'));
                            }
                        }
                    }
                    if (guidPath == null && vol != null && vol["Path"] != null) {
                        guidPath = Convert.ToString(vol["Path"]);
                    }

                    long totalBytes = vol != null && vol["Size"] != null
                        ? Convert.ToInt64(vol["Size"])
                        : (p["Size"] != null ? Convert.ToInt64(p["Size"]) : 0L);
                    long freeBytes = vol != null && vol["SizeRemaining"] != null
                        ? Convert.ToInt64(vol["SizeRemaining"])
                        : 0L;

                    vols.Add(new Dictionary<string, object> {
                        { "partitionNumber", p["PartitionNumber"] != null ? (object)Convert.ToInt32(p["PartitionNumber"]) : null },
                        { "driveLetter", driveLetter },
                        { "mountPaths", mountPaths },
                        { "guidPath", guidPath },
                        { "label", vol != null && vol["FileSystemLabel"] != null ? Convert.ToString(vol["FileSystemLabel"]) : "" },
                        { "fileSystem", vol != null && vol["FileSystem"] != null ? Convert.ToString(vol["FileSystem"]) : "" },
                        { "totalBytes", totalBytes },
                        { "freeBytes", freeBytes }
                    });
                }
            } catch {}

            // Non-elevated fallback via Win32_DiskDrive -> Partition -> LogicalDisk
            if (vols.Count == 0) {
                try {
                    var cimScope = new ManagementScope(CimNs);
                    using (var s = new ManagementObjectSearcher(cimScope, new ObjectQuery(string.Format("SELECT * FROM Win32_DiskDrive WHERE Index = {0}", diskNum)))) {
                        foreach (ManagementObject dd in s.Get()) {
                            foreach (ManagementObject cp in dd.GetRelated("Win32_DiskPartition")) {
                                foreach (ManagementObject ld in cp.GetRelated("Win32_LogicalDisk")) {
                                    string devId = ld["DeviceID"] != null ? Convert.ToString(ld["DeviceID"]) : "";
                                    string dl = devId.Length >= 1 ? char.ToUpperInvariant(devId[0]).ToString() : null;
                                    string guid = null;
                                    if (dl != null) {
                                        try {
                                            var stScope = new ManagementScope(StorageNs);
                                            using (var vs = new ManagementObjectSearcher(stScope, new ObjectQuery(string.Format("SELECT Path FROM MSFT_Volume WHERE DriveLetter = '{0}'", dl)))) {
                                                foreach (ManagementObject v in vs.Get()) {
                                                    if (v["Path"] != null) { guid = Convert.ToString(v["Path"]); break; }
                                                }
                                            }
                                        } catch {}
                                    }
                                    vols.Add(new Dictionary<string, object> {
                                        { "partitionNumber", cp["Index"] != null ? (object)(Convert.ToInt32(cp["Index"]) + 1) : null },
                                        { "driveLetter", dl },
                                        { "mountPaths", new List<string>() },
                                        { "guidPath", guid },
                                        { "label", ld["VolumeName"] != null ? Convert.ToString(ld["VolumeName"]) : "" },
                                        { "fileSystem", ld["FileSystem"] != null ? Convert.ToString(ld["FileSystem"]) : "" },
                                        { "totalBytes", ld["Size"] != null ? Convert.ToInt64(ld["Size"]) : 0L },
                                        { "freeBytes", ld["FreeSpace"] != null ? Convert.ToInt64(ld["FreeSpace"]) : 0L }
                                    });
                                }
                            }
                        }
                    }
                } catch {}
            }
            return vols;
        }

        private static Dictionary<string, object> InspectSingle(string imagePath) {
            string norm = NormPath(imagePath);
            string fmt = FormatFromPath(norm);
            bool exists = File.Exists(norm);
            long hostSize = 0L;
            object lastModMs = null;

            if (exists) {
                try {
                    var fi = new FileInfo(norm);
                    hostSize = fi.Length;
                    lastModMs = ToUnixMs(fi.LastWriteTimeUtc);
                } catch {}
            }

            long logicalSize = hostSize;
            string vhdType = fmt == "iso" ? "ISO" : "Unknown";
            bool attached = false;
            bool isOffline = false;
            bool readOnly = (fmt == "iso");
            object diskNumberObj = null;
            var volumes = new List<Dictionary<string, object>>();

            if (exists) {
                if (fmt == "vhdx" || fmt == "vhd") {
                    try {
                        var vd = VirtDiskNative.GetInfo(norm);
                        if (vd.VirtualSize > 0) logicalSize = (long)vd.VirtualSize;
                        if (vd.PhysicalSize > 0) hostSize = (long)vd.PhysicalSize;
                        if (!string.IsNullOrEmpty(vd.VhdType)) vhdType = vd.VhdType;
                    } catch {}
                }

                try {
                    using (var img = GetDiskImageWmi(norm, fmt)) {
                        attached = img["Attached"] != null && Convert.ToBoolean(img["Attached"]);
                        if (logicalSize == 0 && img["Size"] != null) logicalSize = Convert.ToInt64(img["Size"]);

                        if (attached) {
                            if (fmt == "iso") {
                                readOnly = true;
                                try {
                                    foreach (ManagementObject v in img.GetRelated("MSFT_Volume")) {
                                        string dl = ExtractDriveLetter(null, v);
                                        volumes.Add(new Dictionary<string, object> {
                                            { "partitionNumber", null },
                                            { "driveLetter", dl },
                                            { "mountPaths", new List<string>() },
                                            { "guidPath", v["Path"] != null ? Convert.ToString(v["Path"]) : null },
                                            { "label", v["FileSystemLabel"] != null ? Convert.ToString(v["FileSystemLabel"]) : "" },
                                            { "fileSystem", v["FileSystem"] != null ? Convert.ToString(v["FileSystem"]) : "UDF/ISO" },
                                            { "totalBytes", v["Size"] != null ? Convert.ToInt64(v["Size"]) : hostSize },
                                            { "freeBytes", 0L }
                                        });
                                    }
                                } catch {}
                            } else {
                                int diskNum = -1;
                                if (img["Number"] != null) {
                                    try { diskNum = Convert.ToInt32(img["Number"]); } catch {}
                                }
                                if (diskNum < 0 && img["DevicePath"] != null) {
                                    var m = PhysicalDriveRegex.Match(Convert.ToString(img["DevicePath"]));
                                    if (m.Success) diskNum = int.Parse(m.Groups[1].Value);
                                }
                                if (diskNum >= 0) {
                                    diskNumberObj = diskNum;
                                    try {
                                        var d = GetDiskByNumber(diskNum);
                                        if (d != null) {
                                            isOffline = d["IsOffline"] != null && Convert.ToBoolean(d["IsOffline"]);
                                            readOnly = d["IsReadOnly"] != null && Convert.ToBoolean(d["IsReadOnly"]);
                                            if (logicalSize == 0 && d["Size"] != null) logicalSize = Convert.ToInt64(d["Size"]);
                                        }
                                    } catch {}
                                    volumes = GetVolumeObjectsForDisk(diskNum);
                                }
                            }
                        }
                    }
                } catch {}
            }

            return new Dictionary<string, object> {
                { "path", norm },
                { "format", fmt },
                { "exists", exists },
                { "hostFileSizeBytes", hostSize },
                { "logicalSizeBytes", logicalSize },
                { "vhdType", vhdType },
                { "parentPath", null },
                { "attached", attached },
                { "isOffline", isOffline },
                { "readOnly", readOnly },
                { "diskNumber", diskNumberObj },
                { "volumes", volumes },
                { "lastModifiedMs", lastModMs }
            };
        }

        private static Dictionary<string, object> InspectAll(IDictionary<string, object> payload) {
            var pathMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (payload != null && payload.ContainsKey("knownPaths") && payload["knownPaths"] is IEnumerable) {
                foreach (object item in (IEnumerable)payload["knownPaths"]) {
                    string p = NormPath(Convert.ToString(item));
                    if (!string.IsNullOrEmpty(p) && !pathMap.ContainsKey(p)) pathMap[p] = p;
                }
            }

            // Discover all currently attached VHD/VHDX system-wide
            try {
                var scope = new ManagementScope(StorageNs);
                using (var s = new ManagementObjectSearcher(scope, new ObjectQuery("SELECT Location FROM MSFT_Disk"))) {
                    foreach (ManagementObject d in s.Get()) {
                        string loc = d["Location"] != null ? NormPath(Convert.ToString(d["Location"])) : "";
                        if (!string.IsNullOrEmpty(loc) && (loc.EndsWith(".vhdx", StringComparison.OrdinalIgnoreCase) || loc.EndsWith(".vhd", StringComparison.OrdinalIgnoreCase))) {
                            if (!pathMap.ContainsKey(loc)) pathMap[loc] = loc;
                        }
                    }
                }
            } catch {}

            var list = new List<Dictionary<string, object>>();
            foreach (var kv in pathMap) {
                list.Add(InspectSingle(kv.Value));
            }
            return new Dictionary<string, object> {
                { "disks", list },
                { "availableDriveLetters", GetAvailableDriveLetters() },
                { "hasHyperV", true }
            };
        }

        private static void CheckNtfsHostForMountPath(string mountPath) {
            string root = Path.GetPathRoot(mountPath);
            if (!string.IsNullOrEmpty(root) && root.Length >= 2 && root[1] == ':') {
                try {
                    var di = new DriveInfo(root.Substring(0, 1));
                    if (!string.Equals(di.DriveFormat, "NTFS", StringComparison.OrdinalIgnoreCase)) {
                        throw new Exception(string.Format("Target drive {0}: uses {1}. Windows folder mount points require an NTFS volume.", root[0], di.DriveFormat));
                    }
                } catch (Exception ex) {
                    if (ex.Message.Contains("NTFS")) throw;
                }
            }
        }

        private static string GetVolumeGuidPath(ManagementObject part, ManagementObject vol) {
            string guid = null;
            if (vol != null && vol["Path"] != null) {
                guid = Convert.ToString(vol["Path"]);
            }
            if (string.IsNullOrEmpty(guid) && part != null) {
                var aps = part["AccessPaths"] as string[];
                if (aps != null) {
                    foreach (string ap in aps) {
                        if (!string.IsNullOrEmpty(ap) && VolumeGuidRegex.IsMatch(ap)) {
                            guid = ap;
                            break;
                        }
                    }
                }
            }
            if (!string.IsNullOrEmpty(guid) && !guid.EndsWith("\\")) guid += "\\";
            return guid;
        }

        private static ManagementObject RefreshPartition(int diskNum, ManagementObject currentPart) {
            if (currentPart == null || diskNum < 0) return currentPart;
            int partNum = currentPart["PartitionNumber"] != null ? Convert.ToInt32(currentPart["PartitionNumber"]) : -1;
            if (partNum < 0) return currentPart;
            try {
                var scope = new ManagementScope(StorageNs);
                var q = new ObjectQuery(string.Format("SELECT * FROM MSFT_Partition WHERE DiskNumber = {0} AND PartitionNumber = {1}", diskNum, partNum));
                using (var searcher = new ManagementObjectSearcher(scope, q)) {
                    foreach (ManagementObject p in searcher.Get()) return p;
                }
            } catch {}
            return currentPart;
        }

        private static ManagementObject WaitForVolumeReady(int diskNum, ref ManagementObject part) {
            ManagementObject vol = null;
            for (int i = 0; i < 20; i++) {
                part = RefreshPartition(diskNum, part);
                vol = GetVolumeForPartition(part);
                if (vol != null || !string.IsNullOrEmpty(GetVolumeGuidPath(part, vol))) {
                    return vol;
                }
                Thread.Sleep(250);
            }
            return vol;
        }

        private static void AddFolderAccessPath(int diskNum, ref ManagementObject part, string targetMountPath) {
            CheckNtfsHostForMountPath(targetMountPath);
            part = RefreshPartition(diskNum, part);
            bool alreadyHas = false;
            var aps = part["AccessPaths"] as string[];
            if (aps != null) {
                foreach (string ap in aps) {
                    if (string.Equals(NormPath(ap), targetMountPath, StringComparison.OrdinalIgnoreCase)) {
                        alreadyHas = true;
                        break;
                    }
                }
            }
            if (!Directory.Exists(targetMountPath)) {
                Directory.CreateDirectory(targetMountPath);
            } else if (!alreadyHas && Directory.GetFileSystemEntries(targetMountPath).Length > 0) {
                throw new Exception("Target mount folder must be empty: " + targetMountPath);
            }
            if (alreadyHas) return;

            uint lastRv = 0u;
            for (int attempt = 0; attempt < 3; attempt++) {
                // Note: AccessPath and AssignDriveLetter are mutually exclusive in MSFT_Partition.AddAccessPath
                var add = part.GetMethodParameters("AddAccessPath");
                add["AccessPath"] = targetMountPath;
                var res = part.InvokeMethod("AddAccessPath", add, null);
                lastRv = res != null && res["ReturnValue"] != null ? Convert.ToUInt32(res["ReturnValue"]) : 0u;
                if (lastRv == 0u) {
                    part = RefreshPartition(diskNum, part);
                    return;
                }
                Thread.Sleep(250);
                part = RefreshPartition(diskNum, part);
            }

            // Win32 MountMgr fallback
            var vol = GetVolumeForPartition(part);
            string guidPath = GetVolumeGuidPath(part, vol);
            if (!string.IsNullOrEmpty(guidPath)) {
                string mpWithSlash = targetMountPath.TrimEnd('\\') + "\\";
                if (SetVolumeMountPoint(mpWithSlash, guidPath)) {
                    part = RefreshPartition(diskNum, part);
                    return;
                }
            }

            throw new Exception(string.Format("Failed to mount to folder (WMI={0})", lastRv));
        }

        private static void EnsurePartitionLetter(int diskNum, ref ManagementObject part, string targetLetter) {
            part = RefreshPartition(diskNum, part);
            var vol = GetVolumeForPartition(part);
            string cur = ExtractDriveLetter(part, vol);
            if (string.Equals(cur, targetLetter, StringComparison.OrdinalIgnoreCase)) return;

            // Check drive letter conflict
            foreach (var d in DriveInfo.GetDrives()) {
                if (d.Name.StartsWith(targetLetter + ":", StringComparison.OrdinalIgnoreCase)) {
                    throw new Exception(string.Format("Drive letter {0}: is already in use.", targetLetter));
                }
            }
            if (!string.IsNullOrEmpty(cur)) {
                var rem = part.GetMethodParameters("RemoveAccessPath");
                rem["AccessPath"] = cur + ":\\";
                part.InvokeMethod("RemoveAccessPath", rem, null);
                Thread.Sleep(150);
                part = RefreshPartition(diskNum, part);
            }

            uint lastRv = 0u;
            for (int attempt = 0; attempt < 3; attempt++) {
                // Note: AccessPath and AssignDriveLetter are mutually exclusive in MSFT_Partition.AddAccessPath
                var add = part.GetMethodParameters("AddAccessPath");
                add["AccessPath"] = targetLetter + ":\\";
                var res = part.InvokeMethod("AddAccessPath", add, null);
                lastRv = res != null && res["ReturnValue"] != null ? Convert.ToUInt32(res["ReturnValue"]) : 0u;
                if (lastRv == 0u) {
                    for (int wait = 0; wait < 6; wait++) {
                        part = RefreshPartition(diskNum, part);
                        vol = GetVolumeForPartition(part);
                        if (string.Equals(ExtractDriveLetter(part, vol), targetLetter, StringComparison.OrdinalIgnoreCase)) {
                            return;
                        }
                        Thread.Sleep(200);
                    }
                }
                Thread.Sleep(250);
                part = RefreshPartition(diskNum, part);
            }

            // Win32 MountMgr fallback
            vol = GetVolumeForPartition(part);
            string guidPath = GetVolumeGuidPath(part, vol);
            if (!string.IsNullOrEmpty(guidPath)) {
                if (SetVolumeMountPoint(targetLetter + ":\\", guidPath)) {
                    for (int wait = 0; wait < 6; wait++) {
                        part = RefreshPartition(diskNum, part);
                        vol = GetVolumeForPartition(part);
                        if (string.Equals(ExtractDriveLetter(part, vol), targetLetter, StringComparison.OrdinalIgnoreCase)) {
                            return;
                        }
                        Thread.Sleep(200);
                    }
                    return;
                }
            }

            throw new Exception(string.Format("Failed to assign drive letter {0}: (WMI={1})", targetLetter, lastRv));
        }

        private static string AssignAutoDriveLetter(int diskNum, ref ManagementObject part) {
            part = RefreshPartition(diskNum, part);
            var vol = GetVolumeForPartition(part);
            string cur = ExtractDriveLetter(part, vol);
            if (!string.IsNullOrEmpty(cur)) return cur;

            uint lastRv = 0u;
            try {
                var add = part.GetMethodParameters("AddAccessPath");
                add["AssignDriveLetter"] = true;
                var res = part.InvokeMethod("AddAccessPath", add, null);
                lastRv = res != null && res["ReturnValue"] != null ? Convert.ToUInt32(res["ReturnValue"]) : 0u;
                if (lastRv == 0u) {
                    for (int wait = 0; wait < 8; wait++) {
                        part = RefreshPartition(diskNum, part);
                        vol = GetVolumeForPartition(part);
                        cur = ExtractDriveLetter(part, vol);
                        if (!string.IsNullOrEmpty(cur)) return cur;
                        Thread.Sleep(200);
                    }
                }
            } catch {}

            // Fallback: pick an available drive letter and assign it explicitly (WMI + SetVolumeMountPoint)
            Exception lastEx = null;
            foreach (string candidate in GetAvailableDriveLetters()) {
                try {
                    EnsurePartitionLetter(diskNum, ref part, candidate);
                    return candidate;
                } catch (Exception ex) {
                    lastEx = ex;
                }
            }

            if (lastEx != null) throw lastEx;
            throw new Exception(string.Format("Virtual disk attached, but Windows failed to assign a drive letter (WMI={0}).", lastRv));
        }

        private static Dictionary<string, object> MountDisk(IDictionary<string, object> payload) {
            string fullPath = NormPath(GetStr(payload, "path"));
            if (!File.Exists(fullPath)) throw new Exception("Image file not found: " + fullPath);
            string fmt = FormatFromPath(fullPath);
            if (string.IsNullOrEmpty(fmt)) throw new Exception("Unsupported image format: " + fullPath);

            bool silent = GetBool(payload, "silentPreview", false);
            bool readOnly = GetBool(payload, "readOnly", false) || silent || fmt == "iso";
            bool noDriveLetter = GetBool(payload, "noDriveLetter", false) || silent;

            string targetLetter = null;
            string rawLetter = GetStr(payload, "driveLetter").Trim().TrimEnd(':').ToUpperInvariant();
            if (!noDriveLetter && rawLetter.Length >= 1 && rawLetter[0] >= 'A' && rawLetter[0] <= 'Z') {
                targetLetter = rawLetter.Substring(0, 1);
            }
            string targetMountPath = null;
            string rawMp = NormPath(GetStr(payload, "mountPath"));
            if (!silent && !string.IsNullOrEmpty(rawMp)) {
                targetMountPath = rawMp;
            }

            if (fmt == "iso") {
                using (var img = GetDiskImageWmi(fullPath, fmt)) {
                    bool isAttached = img["Attached"] != null && Convert.ToBoolean(img["Attached"]);
                    if (!isAttached) {
                        var mp = img.GetMethodParameters("Mount");
                        mp["Access"] = (ushort)3; // ReadOnly
                        mp["NoDriveLetter"] = silent;
                        img.InvokeMethod("Mount", mp, null);
                    }
                }

                ManagementObject isoVol = null;
                for (int i = 0; i < 20; i++) {
                    using (var img = GetDiskImageWmi(fullPath, fmt)) {
                        foreach (ManagementObject v in img.GetRelated("MSFT_Volume")) {
                            isoVol = v;
                            break;
                        }
                    }
                    if (isoVol != null) break;
                    Thread.Sleep(250);
                }
                if (isoVol == null) throw new Exception("ISO attached, but no readable volume was found.");

                if (!silent && !string.IsNullOrEmpty(targetLetter)) {
                    string curLetter = ExtractDriveLetter(null, isoVol);
                    if (!string.IsNullOrEmpty(curLetter) && !string.Equals(curLetter, targetLetter, StringComparison.OrdinalIgnoreCase)) {
                        foreach (var d in DriveInfo.GetDrives()) {
                            if (d.Name.StartsWith(targetLetter + ":", StringComparison.OrdinalIgnoreCase)) {
                                throw new Exception(string.Format("Drive letter {0}: is already in use.", targetLetter));
                            }
                        }
                        var cimScope = new ManagementScope(CimNs);
                        using (var s = new ManagementObjectSearcher(cimScope, new ObjectQuery(string.Format("SELECT * FROM Win32_Volume WHERE DriveLetter = '{0}:'", curLetter)))) {
                            foreach (ManagementObject cv in s.Get()) {
                                cv["DriveLetter"] = targetLetter + ":";
                                cv.Put();
                                break;
                            }
                        }
                    }
                }

                return new Dictionary<string, object> {
                    { "disk", InspectSingle(fullPath) },
                    { "guidPath", isoVol["Path"] != null ? Convert.ToString(isoVol["Path"]) : null },
                    { "silent", silent }
                };
            }

            // VHD / VHDX
            bool attachNoLetter = silent || noDriveLetter || !string.IsNullOrEmpty(targetLetter) || !string.IsNullOrEmpty(targetMountPath);
            bool newlyAttached = false;
            using (var img = GetDiskImageWmi(fullPath, fmt)) {
                bool isAttached = img["Attached"] != null && Convert.ToBoolean(img["Attached"]);
                if (!isAttached) {
                    var mp = img.GetMethodParameters("Mount");
                    mp["Access"] = readOnly ? (ushort)3 : (ushort)2; // 3=ReadOnly, 2=ReadWrite
                    mp["NoDriveLetter"] = attachNoLetter;
                    var res = img.InvokeMethod("Mount", mp, null);
                    uint rv = res != null && res["ReturnValue"] != null ? Convert.ToUInt32(res["ReturnValue"]) : 0u;
                    if (rv != 0u) throw new Exception(string.Format("Failed to attach disk image (WMI={0})", rv));
                    newlyAttached = true;
                }
            }

            try {
                int diskNum = -1;
                ManagementObject diskObj = null;
                for (int i = 0; i < 25; i++) {
                    using (var img = GetDiskImageWmi(fullPath, fmt)) {
                        if (img["Number"] != null) {
                            try { diskNum = Convert.ToInt32(img["Number"]); } catch {}
                        }
                        if (diskNum < 0 && img["DevicePath"] != null) {
                            var m = PhysicalDriveRegex.Match(Convert.ToString(img["DevicePath"]));
                            if (m.Success) diskNum = int.Parse(m.Groups[1].Value);
                        }
                    }
                    if (diskNum >= 0) {
                        diskObj = GetDiskByNumber(diskNum);
                        if (diskObj != null) break;
                    }
                    Thread.Sleep(250);
                }
                if (diskObj == null) throw new Exception("Unable to locate attached virtual disk device.");

                bool offline = diskObj["IsOffline"] != null && Convert.ToBoolean(diskObj["IsOffline"]);
                if (offline) {
                    diskObj.InvokeMethod("Online", null, null);
                }

                List<ManagementObject> parts = new List<ManagementObject>();
                for (int i = 0; i < 25; i++) {
                    parts = GetDataPartitions(diskNum);
                    if (parts.Count > 0) break;
                    Thread.Sleep(250);
                }
                if (parts.Count == 0) {
                    throw new Exception("No usable data partition found on this virtual disk (it may be uninitialized or unformatted).");
                }

                ManagementObject targetPart = null;
                if (!string.IsNullOrEmpty(targetLetter)) {
                    foreach (var p in parts) {
                        if (string.Equals(ExtractDriveLetter(p, null), targetLetter, StringComparison.OrdinalIgnoreCase)) {
                            targetPart = p;
                            break;
                        }
                    }
                }
                if (targetPart == null) {
                    ulong maxSz = 0;
                    foreach (var p in parts) {
                        ulong sz = p["Size"] != null ? Convert.ToUInt64(p["Size"]) : 0UL;
                        if (sz >= maxSz) { maxSz = sz; targetPart = p; }
                    }
                }

                var vol = WaitForVolumeReady(diskNum, ref targetPart);

                if (silent) {
                    string guidPath = GetVolumeGuidPath(targetPart, vol);
                    return new Dictionary<string, object> {
                        { "disk", InspectSingle(fullPath) },
                        { "guidPath", guidPath },
                        { "silent", true }
                    };
                }

                if (!string.IsNullOrEmpty(targetMountPath)) {
                    AddFolderAccessPath(diskNum, ref targetPart, targetMountPath);
                }

                if (!noDriveLetter) {
                    if (!string.IsNullOrEmpty(targetLetter)) {
                        EnsurePartitionLetter(diskNum, ref targetPart, targetLetter);
                    } else if (string.IsNullOrEmpty(targetMountPath)) {
                        // Give Windows MountMgr a brief window if we attached with NoDriveLetter=false
                        if (newlyAttached && !attachNoLetter) {
                            for (int i = 0; i < 6; i++) {
                                targetPart = RefreshPartition(diskNum, targetPart);
                                if (!string.IsNullOrEmpty(ExtractDriveLetter(targetPart, GetVolumeForPartition(targetPart)))) {
                                    break;
                                }
                                Thread.Sleep(250);
                            }
                        }
                        AssignAutoDriveLetter(diskNum, ref targetPart);
                    }
                }
            } catch {
                if (newlyAttached) {
                    try {
                        using (var img = GetDiskImageWmi(fullPath, fmt)) {
                            img.InvokeMethod("Dismount", null, null);
                        }
                    } catch {}
                }
                throw;
            }

            return new Dictionary<string, object> {
                { "disk", InspectSingle(fullPath) },
                { "silent", false }
            };
        }

        private static Dictionary<string, object> DismountDisk(IDictionary<string, object> payload) {
            string fullPath = NormPath(GetStr(payload, "path"));
            if (!File.Exists(fullPath)) throw new Exception("Image file not found: " + fullPath);
            string fmt = FormatFromPath(fullPath);
            using (var img = GetDiskImageWmi(fullPath, fmt)) {
                bool isAttached = img["Attached"] != null && Convert.ToBoolean(img["Attached"]);
                if (isAttached) {
                    img.InvokeMethod("Dismount", null, null);
                }
            }
            return new Dictionary<string, object> { { "disk", InspectSingle(fullPath) } };
        }

        private static void WriteCreateProgress(
            string progressFile,
            string phase,
            double percent,
            long writtenBytes,
            long totalBytes,
            double speedBps,
            double elapsedSec,
            object etaSec) {
            if (string.IsNullOrEmpty(progressFile)) return;
            try {
                var ser = new JavaScriptSerializer();
                string json = ser.Serialize(new Dictionary<string, object> {
                    { "phase", phase },
                    { "percent", Math.Round(Math.Max(0.0, Math.Min(100.0, percent)), 1) },
                    { "writtenBytes", writtenBytes },
                    { "totalBytes", totalBytes },
                    { "speedBytesPerSec", Math.Round(Math.Max(0.0, speedBps), 0) },
                    { "elapsedSeconds", Math.Round(Math.Max(0.0, elapsedSec), 1) },
                    { "etaSeconds", etaSec }
                });
                string tmp = progressFile + ".tmp";
                File.WriteAllText(tmp, json, new UTF8Encoding(false));
                if (File.Exists(progressFile)) File.Delete(progressFile);
                File.Move(tmp, progressFile);
            } catch {}
        }

        private static Dictionary<string, object> CreateDisk(IDictionary<string, object> payload) {
            string dir = NormPath(GetStr(payload, "directory"));
            if (string.IsNullOrEmpty(dir)) throw new Exception("Target directory cannot be empty.");
            if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);

            string fmt = GetStr(payload, "format").ToLowerInvariant() == "vhd" ? "vhd" : "vhdx";
            string cleanName = GetStr(payload, "name").Trim();
            if (string.IsNullOrEmpty(cleanName)) throw new Exception("Disk name cannot be empty.");
            if (cleanName.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) throw new Exception("Disk name contains invalid characters.");
            if (!cleanName.EndsWith("." + fmt, StringComparison.OrdinalIgnoreCase)) cleanName = cleanName + "." + fmt;

            string fullPath = Path.Combine(dir, cleanName);
            if (File.Exists(fullPath)) throw new Exception("Target file already exists: " + fullPath);

            double sizeGB = GetDouble(payload, "sizeGB", 100);
            if (sizeGB < 0.1) throw new Exception("Size must be at least 0.1 GB.");
            if (fmt == "vhd" && sizeGB > 2040) throw new Exception("Legacy VHD format supports up to 2040 GB. Use VHDX for larger disks.");

            ulong sizeBytes = (ulong)Math.Ceiling(sizeGB * 1024.0) * 1024UL * 1024UL;
            bool isFixed = string.Equals(GetStr(payload, "vhdType"), "Fixed", StringComparison.OrdinalIgnoreCase);
            ushort partStyle = string.Equals(GetStr(payload, "partitionStyle"), "MBR", StringComparison.OrdinalIgnoreCase) ? (ushort)1 : (ushort)2;
            string fs = GetStr(payload, "fileSystem");
            if (fs != "NTFS" && fs != "ReFS" && fs != "exFAT") fs = "NTFS";
            string label = GetStr(payload, "volumeLabel").Trim();
            if (string.IsNullOrEmpty(label)) label = Path.GetFileNameWithoutExtension(cleanName);
            bool mountAfter = GetBool(payload, "mountAfterCreate", true);
            bool noDriveLetter = GetBool(payload, "noDriveLetter", false);
            uint blockSize = (uint)Math.Max(0, GetInt(payload, "blockSizeBytes", 0));
            if (fmt != "vhdx") blockSize = 0;
            string progressFile = GetStr(payload, "progressFile");
            string cancelFile = GetStr(payload, "cancelFile");

            string mountPath = NormPath(GetStr(payload, "mountPath"));
            if (!string.IsNullOrEmpty(mountPath)) CheckNtfsHostForMountPath(mountPath);

            var sw = Stopwatch.StartNew();
            WriteCreateProgress(progressFile, "allocating", 0.0, 0L, (long)sizeBytes, 0.0, 0.0, null);

            VirtDiskNative.Create(
                fullPath,
                sizeBytes,
                isFixed,
                blockSize,
                delegate(double ratio, ulong written) {
                    double elapsed = sw.Elapsed.TotalSeconds;
                    double speed = (elapsed > 0.5 && written > 0UL) ? ((double)written / elapsed) : 0.0;
                    object eta = null;
                    if (speed > 0.0 && ratio > 0.005 && ratio < 1.0) {
                        double remBytes = (double)sizeBytes - (double)written;
                        eta = Math.Round(remBytes / speed, 0);
                    }
                    double overallPct = isFixed ? (ratio * 92.0) : (ratio * 60.0);
                    WriteCreateProgress(progressFile, "allocating", overallPct, (long)written, (long)sizeBytes, speed, elapsed, eta);
                },
                delegate() {
                    return !string.IsNullOrEmpty(cancelFile) && File.Exists(cancelFile);
                });

            try {
                WriteCreateProgress(progressFile, "initializing", 94.0, (long)sizeBytes, (long)sizeBytes, 0.0, sw.Elapsed.TotalSeconds, 5);
                using (var img = GetDiskImageWmi(fullPath, fmt)) {
                    var mp = img.GetMethodParameters("Mount");
                    mp["Access"] = (ushort)2; // ReadWrite
                    mp["NoDriveLetter"] = true;
                    img.InvokeMethod("Mount", mp, null);
                }

                int diskNum = -1;
                ManagementObject diskObj = null;
                for (int i = 0; i < 25; i++) {
                    using (var img = GetDiskImageWmi(fullPath, fmt)) {
                        if (img["Number"] != null) {
                            try { diskNum = Convert.ToInt32(img["Number"]); } catch {}
                        }
                        if (diskNum < 0 && img["DevicePath"] != null) {
                            var m = PhysicalDriveRegex.Match(Convert.ToString(img["DevicePath"]));
                            if (m.Success) diskNum = int.Parse(m.Groups[1].Value);
                        }
                    }
                    if (diskNum >= 0) {
                        diskObj = GetDiskByNumber(diskNum);
                        if (diskObj != null) break;
                    }
                    Thread.Sleep(250);
                }
                if (diskObj == null) throw new Exception("Virtual disk created, but failed to bring online for initialization.");

                if (diskObj["IsOffline"] != null && Convert.ToBoolean(diskObj["IsOffline"])) {
                    diskObj.InvokeMethod("Online", null, null);
                }

                var initP = diskObj.GetMethodParameters("Initialize");
                initP["PartitionStyle"] = partStyle;
                diskObj.InvokeMethod("Initialize", initP, null);

                WriteCreateProgress(progressFile, "formatting", 96.0, (long)sizeBytes, (long)sizeBytes, 0.0, sw.Elapsed.TotalSeconds, 3);
                var cpP = diskObj.GetMethodParameters("CreatePartition");
                cpP["UseMaximumSize"] = true;
                cpP["AssignDriveLetter"] = false;
                var cpRes = diskObj.InvokeMethod("CreatePartition", cpP, null);
                uint cpRv = cpRes != null && cpRes["ReturnValue"] != null ? Convert.ToUInt32(cpRes["ReturnValue"]) : 0u;
                if (cpRv != 0u) throw new Exception(string.Format("Failed to create partition (WMI={0})", cpRv));

                ManagementObject part = null;
                ManagementObject vol = null;
                for (int i = 0; i < 25; i++) {
                    var parts = GetDataPartitions(diskNum);
                    if (parts.Count > 0) {
                        part = parts[parts.Count - 1];
                        vol = GetVolumeForPartition(part);
                        if (vol != null) break;
                    }
                    Thread.Sleep(300);
                }
                if (part == null || vol == null) throw new Exception("Partition created, but volume could not be located for formatting.");

                var fmtP = vol.GetMethodParameters("Format");
                fmtP["FileSystem"] = fs;
                fmtP["FileSystemLabel"] = label;
                fmtP["Full"] = false;
                fmtP["Force"] = true;
                var fmtRes = vol.InvokeMethod("Format", fmtP, null);
                uint fmtRv = fmtRes != null && fmtRes["ReturnValue"] != null ? Convert.ToUInt32(fmtRes["ReturnValue"]) : 0u;
                if (fmtRv != 0u) throw new Exception(string.Format("Failed to format volume as {0} (WMI={1})", fs, fmtRv));

                WriteCreateProgress(progressFile, "mounting", 99.0, (long)sizeBytes, (long)sizeBytes, 0.0, sw.Elapsed.TotalSeconds, 1);
                if (mountAfter) {
                    if (!string.IsNullOrEmpty(mountPath)) {
                        AddFolderAccessPath(diskNum, ref part, mountPath);
                    }
                    if (!noDriveLetter) {
                        string rawLetter = GetStr(payload, "driveLetter").Trim().TrimEnd(':').ToUpperInvariant();
                        if (rawLetter.Length >= 1 && rawLetter[0] >= 'A' && rawLetter[0] <= 'Z') {
                            try {
                                EnsurePartitionLetter(diskNum, ref part, rawLetter.Substring(0, 1));
                            } catch {
                                AssignAutoDriveLetter(diskNum, ref part);
                            }
                        } else if (string.IsNullOrEmpty(mountPath)) {
                            AssignAutoDriveLetter(diskNum, ref part);
                        }
                    }
                } else {
                    using (var img = GetDiskImageWmi(fullPath, fmt)) {
                        img.InvokeMethod("Dismount", null, null);
                    }
                }
                WriteCreateProgress(progressFile, "done", 100.0, (long)sizeBytes, (long)sizeBytes, 0.0, sw.Elapsed.TotalSeconds, 0);
            } catch {
                try {
                    using (var img = GetDiskImageWmi(fullPath, fmt)) {
                        img.InvokeMethod("Dismount", null, null);
                    }
                } catch {}
                throw;
            }

            return new Dictionary<string, object> { { "disk", InspectSingle(fullPath) } };
        }

        private static Dictionary<string, object> OptimizeDisk(IDictionary<string, object> payload) {
            string fullPath = NormPath(GetStr(payload, "path"));
            if (!File.Exists(fullPath)) throw new Exception("File not found: " + fullPath);
            string fmt = FormatFromPath(fullPath);
            long beforeBytes = new FileInfo(fullPath).Length;
            bool fullMode = !string.Equals(GetStr(payload, "mode"), "Quick", StringComparison.OrdinalIgnoreCase);

            var prevInfo = InspectSingle(fullPath);
            bool wasAttached = (bool)prevInfo["attached"];
            string prevLetter = null;
            string prevMountPath = null;
            var prevVols = prevInfo["volumes"] as List<Dictionary<string, object>>;
            if (prevVols != null && prevVols.Count > 0) {
                prevLetter = prevVols[0]["driveLetter"] as string;
                var mps = prevVols[0]["mountPaths"] as List<string>;
                if (mps != null && mps.Count > 0) prevMountPath = mps[0];
            }

            if (wasAttached) {
                using (var img = GetDiskImageWmi(fullPath, fmt)) img.InvokeMethod("Dismount", null, null);
            }

            try {
                if (fullMode) {
                    using (var img = GetDiskImageWmi(fullPath, fmt)) {
                        var mp = img.GetMethodParameters("Mount");
                        mp["Access"] = (ushort)3; // ReadOnly
                        mp["NoDriveLetter"] = true;
                        img.InvokeMethod("Mount", mp, null);
                    }
                    try {
                        VirtDiskNative.Compact(fullPath);
                    } finally {
                        try { using (var img = GetDiskImageWmi(fullPath, fmt)) img.InvokeMethod("Dismount", null, null); } catch {}
                    }
                } else {
                    VirtDiskNative.Compact(fullPath);
                }
            } finally {
                if (wasAttached) {
                    try {
                        MountDisk(new Dictionary<string, object> {
                            { "path", fullPath },
                            { "driveLetter", prevLetter },
                            { "mountPath", prevMountPath },
                            { "noDriveLetter", string.IsNullOrEmpty(prevLetter) && !string.IsNullOrEmpty(prevMountPath) }
                        });
                    } catch {}
                }
            }

            long afterBytes = new FileInfo(fullPath).Length;
            return new Dictionary<string, object> {
                { "disk", InspectSingle(fullPath) },
                { "beforeBytes", beforeBytes },
                { "afterBytes", afterBytes },
                { "savedBytes", Math.Max(0L, beforeBytes - afterBytes) }
            };
        }

        private static Dictionary<string, object> ResizeDisk(IDictionary<string, object> payload) {
            string fullPath = NormPath(GetStr(payload, "path"));
            if (!File.Exists(fullPath)) throw new Exception("File not found: " + fullPath);
            string fmt = FormatFromPath(fullPath);
            double newSizeGB = GetDouble(payload, "newSizeGB", 0);
            ulong newSizeBytes = (ulong)Math.Ceiling(newSizeGB * 1024.0) * 1024UL * 1024UL;
            bool extendPart = GetBool(payload, "extendPartition", true);

            var vd = VirtDiskNative.GetInfo(fullPath);
            if (newSizeBytes <= vd.VirtualSize) {
                throw new Exception(string.Format("New size must be larger than current logical size ({0:0.##} GB).", vd.VirtualSize / 1073741824.0));
            }

            var prevInfo = InspectSingle(fullPath);
            bool wasAttached = (bool)prevInfo["attached"];
            string prevLetter = null;
            string prevMountPath = null;
            var prevVols = prevInfo["volumes"] as List<Dictionary<string, object>>;
            if (prevVols != null && prevVols.Count > 0) {
                prevLetter = prevVols[0]["driveLetter"] as string;
                var mps = prevVols[0]["mountPaths"] as List<string>;
                if (mps != null && mps.Count > 0) prevMountPath = mps[0];
            }

            if (wasAttached) {
                using (var img = GetDiskImageWmi(fullPath, fmt)) img.InvokeMethod("Dismount", null, null);
            }

            try {
                VirtDiskNative.Expand(fullPath, newSizeBytes);

                if (extendPart) {
                    using (var img = GetDiskImageWmi(fullPath, fmt)) {
                        var mp = img.GetMethodParameters("Mount");
                        mp["Access"] = (ushort)2;
                        mp["NoDriveLetter"] = true;
                        img.InvokeMethod("Mount", mp, null);
                    }
                    try {
                        int diskNum = -1;
                        ManagementObject diskObj = null;
                        for (int i = 0; i < 20; i++) {
                            using (var img = GetDiskImageWmi(fullPath, fmt)) {
                                if (img["Number"] != null) { try { diskNum = Convert.ToInt32(img["Number"]); } catch {} }
                                if (diskNum < 0 && img["DevicePath"] != null) {
                                    var m = PhysicalDriveRegex.Match(Convert.ToString(img["DevicePath"]));
                                    if (m.Success) diskNum = int.Parse(m.Groups[1].Value);
                                }
                            }
                            if (diskNum >= 0) {
                                diskObj = GetDiskByNumber(diskNum);
                                if (diskObj != null) break;
                            }
                            Thread.Sleep(250);
                        }
                        if (diskObj != null) {
                            if (diskObj["IsOffline"] != null && Convert.ToBoolean(diskObj["IsOffline"])) diskObj.InvokeMethod("Online", null, null);
                            try { diskObj.InvokeMethod("Refresh", null, null); } catch {}
                            var parts = GetDataPartitions(diskNum);
                            if (parts.Count > 0) {
                                ManagementObject lastPart = parts[parts.Count - 1];
                                var sup = lastPart.InvokeMethod("GetSupportedSize", null, null);
                                if (sup != null && sup["SizeMax"] != null) {
                                    ulong maxSz = Convert.ToUInt64(sup["SizeMax"]);
                                    ulong curSz = lastPart["Size"] != null ? Convert.ToUInt64(lastPart["Size"]) : 0UL;
                                    if (maxSz > curSz) {
                                        var rp = lastPart.GetMethodParameters("Resize");
                                        rp["Size"] = maxSz;
                                        lastPart.InvokeMethod("Resize", rp, null);
                                    }
                                }
                            }
                        }
                    } finally {
                        try { using (var img = GetDiskImageWmi(fullPath, fmt)) img.InvokeMethod("Dismount", null, null); } catch {}
                    }
                }
            } finally {
                if (wasAttached) {
                    try {
                        MountDisk(new Dictionary<string, object> {
                            { "path", fullPath },
                            { "driveLetter", prevLetter },
                            { "mountPath", prevMountPath },
                            { "noDriveLetter", string.IsNullOrEmpty(prevLetter) && !string.IsNullOrEmpty(prevMountPath) }
                        });
                    } catch {}
                }
            }

            return new Dictionary<string, object> { { "disk", InspectSingle(fullPath) } };
        }

        private static Dictionary<string, object> ConvertDisk(IDictionary<string, object> payload) {
            string src = NormPath(GetStr(payload, "sourcePath"));
            string dst = NormPath(GetStr(payload, "destinationPath"));
            if (!File.Exists(src)) throw new Exception("Source file not found: " + src);
            if (File.Exists(dst)) throw new Exception("Destination file already exists: " + dst);

            var srcInfo = InspectSingle(src);
            if ((bool)srcInfo["attached"]) throw new Exception("Please dismount the source virtual disk before cloning or converting.");

            string dstDir = Path.GetDirectoryName(dst);
            if (!string.IsNullOrEmpty(dstDir) && !Directory.Exists(dstDir)) Directory.CreateDirectory(dstDir);

            bool isFixed = string.Equals(GetStr(payload, "targetType"), "Fixed", StringComparison.OrdinalIgnoreCase);
            VirtDiskNative.CloneConvert(src, dst, isFixed);
            return new Dictionary<string, object> { { "disk", InspectSingle(dst) } };
        }

        private static void AssertSafeRoot(string rootPath) {
            if (!VolumeGuidRegex.IsMatch(rootPath) && !DriveRootRegex.IsMatch(rootPath)) {
                throw new Exception("Access to this root path is not allowed.");
            }
        }

        private static Dictionary<string, object> FsListDir(IDictionary<string, object> payload) {
            string rootPath = GetStr(payload, "rootPath");
            string relPath = GetStr(payload, "relPath").TrimStart('\\');
            AssertSafeRoot(rootPath);
            string baseDir = rootPath.TrimEnd('\\') + "\\";
            string target = string.IsNullOrEmpty(relPath) ? baseDir : Path.Combine(baseDir, relPath);
            var di = new DirectoryInfo(target);
            if (!di.Exists) throw new Exception("Directory not found.");
            var entries = new List<Dictionary<string, object>>();
            foreach (var item in di.EnumerateFileSystemInfos()) {
                try {
                    bool isDir = (item.Attributes & FileAttributes.Directory) != 0;
                    string childRel = string.IsNullOrEmpty(relPath) ? item.Name : relPath + "\\" + item.Name;
                    long sz = isDir ? 0L : ((FileInfo)item).Length;
                    entries.Add(new Dictionary<string, object> {
                        { "relPath", childRel },
                        { "parentPath", relPath },
                        { "name", item.Name },
                        { "isDir", isDir },
                        { "sizeBytes", sz },
                        { "mtimeMs", ToUnixMs(item.LastWriteTimeUtc) },
                        { "ext", isDir ? "" : item.Extension.ToLowerInvariant() }
                    });
                } catch {}
            }
            return new Dictionary<string, object> { { "entries", entries } };
        }

        private static Dictionary<string, object> FsReadFile(IDictionary<string, object> payload) {
            string rootPath = GetStr(payload, "rootPath");
            string relPath = GetStr(payload, "relPath").TrimStart('\\');
            int maxBytes = Math.Max(1, GetInt(payload, "maxBytes", 524288));
            AssertSafeRoot(rootPath);
            string full = Path.Combine(rootPath.TrimEnd('\\') + "\\", relPath);
            var fi = new FileInfo(full);
            if (!fi.Exists) throw new Exception("File not found.");
            long len = fi.Length;
            int toRead = (int)Math.Min(len, (long)maxBytes);
            byte[] buf = new byte[toRead];
            int read = 0;
            using (var fs = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) {
                read = fs.Read(buf, 0, toRead);
            }
            if (read < toRead) {
                var trimmed = new byte[read];
                Buffer.BlockCopy(buf, 0, trimmed, 0, read);
                buf = trimmed;
            }
            return new Dictionary<string, object> {
                { "base64", Convert.ToBase64String(buf) },
                { "sizeBytes", len },
                { "truncated", len > maxBytes },
                { "mtimeMs", ToUnixMs(fi.LastWriteTimeUtc) }
            };
        }

        private static void CopyDirectoryRecursive(string srcDir, string dstDir) {
            Directory.CreateDirectory(dstDir);
            foreach (string f in Directory.GetFiles(srcDir)) {
                File.Copy(f, Path.Combine(dstDir, Path.GetFileName(f)), true);
            }
            foreach (string sub in Directory.GetDirectories(srcDir)) {
                CopyDirectoryRecursive(sub, Path.Combine(dstDir, Path.GetFileName(sub)));
            }
        }

        private static Dictionary<string, object> FsCopyOut(IDictionary<string, object> payload) {
            string rootPath = GetStr(payload, "rootPath");
            string relPath = GetStr(payload, "relPath").TrimStart('\\');
            string destPath = NormPath(GetStr(payload, "destPath"));
            AssertSafeRoot(rootPath);
            string full = Path.Combine(rootPath.TrimEnd('\\') + "\\", relPath);
            if (Directory.Exists(full)) {
                CopyDirectoryRecursive(full, destPath);
            } else if (File.Exists(full)) {
                string d = Path.GetDirectoryName(destPath);
                if (!string.IsNullOrEmpty(d) && !Directory.Exists(d)) Directory.CreateDirectory(d);
                File.Copy(full, destPath, true);
            } else {
                throw new Exception("Source file not found.");
            }
            return new Dictionary<string, object> { { "destPath", destPath } };
        }

        public static Dictionary<string, object> AutoMountBoot(string configPath) {
            var mounted = new List<string>();
            if (string.IsNullOrEmpty(configPath) || !File.Exists(configPath)) {
                return new Dictionary<string, object> { { "mounted", mounted } };
            }
            var ser = new JavaScriptSerializer();
            ser.MaxJsonLength = int.MaxValue;
            var cfg = ser.DeserializeObject(File.ReadAllText(configPath, Encoding.UTF8)) as Dictionary<string, object>;
            if (cfg != null && cfg.ContainsKey("diskMeta") && cfg["diskMeta"] is Dictionary<string, object>) {
                var metaMap = (Dictionary<string, object>)cfg["diskMeta"];
                foreach (var kv in metaMap) {
                    var meta = kv.Value as Dictionary<string, object>;
                    if (meta != null && GetBool(meta, "autoMountOnBoot", false) && File.Exists(kv.Key)) {
                        try {
                            string letter = GetStr(meta, "preferredDriveLetter");
                            string mp = GetStr(meta, "preferredMountPath");
                            MountDisk(new Dictionary<string, object> {
                                { "path", kv.Key },
                                { "driveLetter", letter },
                                { "mountPath", mp },
                                { "noDriveLetter", string.IsNullOrEmpty(letter) && !string.IsNullOrEmpty(mp) }
                            });
                            mounted.Add(kv.Key);
                        } catch {}
                    }
                }
            }
            return new Dictionary<string, object> { { "mounted", mounted } };
        }

        public static object ExecuteAction(string action, IDictionary<string, object> payload) {
            switch (action) {
                case "ping": {
                    var principal = new WindowsPrincipal(WindowsIdentity.GetCurrent());
                    return new Dictionary<string, object> {
                        { "ok", true },
                        { "version", "1.2.2" },
                        { "pid", Process.GetCurrentProcess().Id },
                        { "isAdmin", principal.IsInRole(WindowsBuiltInRole.Administrator) }
                    };
                }
                case "inspectAll": return InspectAll(payload);
                case "mountDisk": return MountDisk(payload);
                case "dismountDisk": return DismountDisk(payload);
                case "createDisk": return CreateDisk(payload);
                case "optimizeDisk": return OptimizeDisk(payload);
                case "resizeDisk": return ResizeDisk(payload);
                case "convertDisk": return ConvertDisk(payload);
                case "fsListDir": return FsListDir(payload);
                case "fsReadFile": return FsReadFile(payload);
                case "fsCopyOut": return FsCopyOut(payload);
                case "autoMountBoot": return AutoMountBoot(GetStr(payload, "configPath"));
                default: throw new Exception("Unknown disk action: " + action);
            }
        }
    }

    internal static class TaskHelper {
        private static int RunSchtasks(string args, out string stdout, out string stderr) {
            var psi = new ProcessStartInfo {
                FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "schtasks.exe"),
                Arguments = args,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            using (var p = Process.Start(psi)) {
                stdout = p.StandardOutput.ReadToEnd();
                stderr = p.StandardError.ReadToEnd();
                p.WaitForExit(15000);
                return p.ExitCode;
            }
        }

        public static Dictionary<string, object> GetStatus(string taskName) {
            string stdout, stderr;
            int code = RunSchtasks(string.Format("/Query /TN \"{0}\" /XML", taskName), out stdout, out stderr);
            if (code != 0) {
                return new Dictionary<string, object> {
                    { "installed", false },
                    { "registeredHelperDir", null }
                };
            }
            string regDir = null;
            var m = Regex.Match(stdout, @"<Command>([^<]+)</Command>", RegexOptions.IgnoreCase);
            if (m.Success) {
                string cmd = m.Groups[1].Value.Trim().Trim('"');
                try { regDir = Path.GetDirectoryName(cmd); } catch {}
            }
            return new Dictionary<string, object> {
                { "installed", true },
                { "registeredHelperDir", regDir }
            };
        }

        private static string XmlEscape(string s) {
            return (s ?? "").Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace("\"", "&quot;");
        }

        public static Dictionary<string, object> Install(string taskName, string helperExe, string configPath, string allowedSid, string pipeName) {
            if (!File.Exists(helperExe)) throw new Exception("Helper binary not found: " + helperExe);
            string stdout, stderr;
            RunSchtasks(string.Format("/End /TN \"{0}\"", taskName), out stdout, out stderr);
            Thread.Sleep(300);

            var argSb = new StringBuilder();
            argSb.AppendFormat("--daemon --pipe \"{0}\" --auto-mount", pipeName);
            if (!string.IsNullOrEmpty(allowedSid)) argSb.AppendFormat(" --allowed-sid \"{0}\"", allowedSid);
            if (!string.IsNullOrEmpty(configPath)) argSb.AppendFormat(" --config \"{0}\"", configPath);

            string xml = string.Format(@"<?xml version=""1.0"" encoding=""UTF-16""?>
<Task version=""1.4"" xmlns=""http://schemas.microsoft.com/windows/2004/02/mit/task"">
  <RegistrationInfo>
    <Description>WocowVirtualDisk background privileged disk helper and boot auto-mount service</Description>
  </RegistrationInfo>
  <Triggers>
    <BootTrigger><Enabled>true</Enabled></BootTrigger>
    <LogonTrigger><Enabled>true</Enabled></LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id=""Author"">
      <UserId>S-1-5-18</UserId>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context=""Author"">
    <Exec>
      <Command>{0}</Command>
      <Arguments>{1}</Arguments>
      <WorkingDirectory>{2}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>", XmlEscape(helperExe), XmlEscape(argSb.ToString()), XmlEscape(Path.GetDirectoryName(helperExe)));

            string tmpXml = Path.Combine(Path.GetTempPath(), "wvd-task-" + Guid.NewGuid().ToString("N") + ".xml");
            try {
                File.WriteAllText(tmpXml, xml, Encoding.Unicode);
                int code = RunSchtasks(string.Format("/Create /TN \"{0}\" /XML \"{1}\" /F", taskName, tmpXml), out stdout, out stderr);
                if (code != 0) throw new Exception("Failed to register task: " + (string.IsNullOrWhiteSpace(stderr) ? stdout : stderr));
                RunSchtasks(string.Format("/Run /TN \"{0}\"", taskName), out stdout, out stderr);
                Thread.Sleep(500);
            } finally {
                try { File.Delete(tmpXml); } catch {}
            }
            return GetStatus(taskName);
        }

        public static Dictionary<string, object> Uninstall(string taskName) {
            string stdout, stderr;
            RunSchtasks(string.Format("/End /TN \"{0}\"", taskName), out stdout, out stderr);
            RunSchtasks(string.Format("/Delete /TN \"{0}\" /F", taskName), out stdout, out stderr);
            return GetStatus(taskName);
        }
    }

    // One elevated process owns one temporary share. The parent holds the pipe
    // open for the entire lease, including when minimized to the tray.
    internal static class SmbLease {
        private const string Namespace = @"root\Microsoft\Windows\SMB";
        private const string MarkerPrefix = "WocowVirtualDisk ";
        private const string ManagedUserComment = "WocowVirtualDisk Managed SMB Account";
        private const uint ManagedUserFlags = 0x0001u | 0x0200u | 0x10000u | 0x0040u; // UF_SCRIPT | UF_NORMAL_ACCOUNT | UF_DONT_EXPIRE_PASSWD | UF_PASSWD_CANT_CHANGE

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WIN32_FIND_DATAW {
            public uint dwFileAttributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME ftCreationTime;
            public System.Runtime.InteropServices.ComTypes.FILETIME ftLastAccessTime;
            public System.Runtime.InteropServices.ComTypes.FILETIME ftLastWriteTime;
            public uint nFileSizeHigh;
            public uint nFileSizeLow;
            public uint dwReserved0;
            public uint dwReserved1;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string cFileName;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
            public string cAlternateFileName;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct USER_INFO_1 {
            public string usri1_name;
            public string usri1_password;
            public uint usri1_password_age;
            public uint usri1_priv;
            public string usri1_home_dir;
            public string usri1_comment;
            public uint usri1_flags;
            public string usri1_script_path;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct USER_INFO_1003 {
            public string usri1003_password;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct USER_INFO_1008 {
            public uint usri1008_flags;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct LOCALGROUP_MEMBERS_INFO_3 {
            public string lgrmi3_domainandname;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct LSA_UNICODE_STRING {
            public ushort Length;
            public ushort MaximumLength;
            public IntPtr Buffer;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct LSA_OBJECT_ATTRIBUTES {
            public int Length;
            public IntPtr RootDirectory;
            public IntPtr ObjectName;
            public uint Attributes;
            public IntPtr SecurityDescriptor;
            public IntPtr SecurityQualityOfService;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr FindFirstFileW(string lpFileName, out WIN32_FIND_DATAW lpFindFileData);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool FindClose(IntPtr hFindFile);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        private static extern int NetShareDel(string servername, string netname, int reserved);

        [DllImport("netapi32.dll")]
        private static extern int NetApiBufferFree(IntPtr Buffer);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        private static extern int NetUserGetInfo(string servername, string username, uint level, out IntPtr bufptr);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        private static extern int NetUserAdd(string servername, uint level, ref USER_INFO_1 buf, out uint parm_err);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        private static extern int NetUserSetInfo(string servername, string username, uint level, ref USER_INFO_1003 buf, out uint parm_err);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        private static extern int NetUserSetInfo(string servername, string username, uint level, ref USER_INFO_1008 buf, out uint parm_err);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        private static extern int NetLocalGroupAddMembers(string servername, string groupname, uint level, ref LOCALGROUP_MEMBERS_INFO_3 buf, uint totalentries);

        [DllImport("advapi32.dll")]
        private static extern uint LsaOpenPolicy(IntPtr SystemName, ref LSA_OBJECT_ATTRIBUTES ObjectAttributes, uint DesiredAccess, out IntPtr PolicyHandle);

        [DllImport("advapi32.dll")]
        private static extern uint LsaAddAccountRights(IntPtr PolicyHandle, byte[] AccountSid, [In] LSA_UNICODE_STRING[] UserRights, uint CountOfRights);

        [DllImport("advapi32.dll")]
        private static extern uint LsaClose(IntPtr ObjectHandle);

        private static readonly HashSet<string> ReservedAccountNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
            "administrator", "admin", "guest", "defaultaccount", "wdagutilityaccount",
            "system", "localservice", "networkservice", "everyone", "users",
            "authenticated users", "anonymous", "krbtgt", "none", "homegroupuser$"
        };

        private static string Decode(string value) {
            return Encoding.UTF8.GetString(Convert.FromBase64String(value));
        }

        private static string ReadPipeLine(Stream stream) {
            var bytes = new List<byte>(128);
            while (true) {
                int b = stream.ReadByte();
                if (b < 0) return bytes.Count == 0 ? null : Encoding.UTF8.GetString(bytes.ToArray());
                if (b == '\n') break;
                if (b != '\r') bytes.Add((byte)b);
                if (bytes.Count > 16384) throw new InvalidOperationException("Invalid SMB pipe handshake.");
            }
            return Encoding.UTF8.GetString(bytes.ToArray());
        }

        private static void ThrowFriendlyNetUserError(int err, string username) {
            if (err == 2245 || err == 1325 || err == 1324) {
                throw new InvalidOperationException(
                    "SMB 密码不符合当前系统的密码安全策略（错误码 " + err + "）：请使用至少 8 位且包含大小写字母和数字的密码，或点击「随机生成」。");
            }
            if (err == 2202) {
                throw new InvalidOperationException(
                    "SMB 专用用户名 \"" + username + "\" 无效（不能与计算机名相同或包含保留符号），请更换名称（如 wocow_smb）。");
            }
            throw new Win32Exception(err);
        }

        private static void HideFromWelcomeScreen(string username) {
            try {
                using (var hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                using (var key = hklm.CreateSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList")) {
                    if (key != null) {
                        key.SetValue(username, 0, RegistryValueKind.DWord);
                    }
                }
            } catch {}
        }

        private static void ConfigureSmbLogonRights(string username) {
            IntPtr policy = IntPtr.Zero;
            var allocated = new List<IntPtr>(3);
            try {
                var ntAcc = new NTAccount(Environment.MachineName, username);
                var sid = (SecurityIdentifier)ntAcc.Translate(typeof(SecurityIdentifier));
                byte[] sidBytes = new byte[sid.BinaryLength];
                sid.GetBinaryForm(sidBytes, 0);

                var attrs = new LSA_OBJECT_ATTRIBUTES();
                attrs.Length = Marshal.SizeOf(typeof(LSA_OBJECT_ATTRIBUTES));
                // POLICY_LOOKUP_NAMES (0x800) | POLICY_CREATE_ACCOUNT (0x10)
                if (LsaOpenPolicy(IntPtr.Zero, ref attrs, 0x00000810u, out policy) != 0u || policy == IntPtr.Zero) {
                    return;
                }

                string[] rightNames = new string[] {
                    "SeNetworkLogonRight",
                    "SeDenyInteractiveLogonRight",
                    "SeDenyRemoteInteractiveLogonRight"
                };
                var rights = new LSA_UNICODE_STRING[rightNames.Length];
                for (int i = 0; i < rightNames.Length; i++) {
                    string r = rightNames[i];
                    IntPtr ptr = Marshal.StringToHGlobalUni(r);
                    allocated.Add(ptr);
                    rights[i] = new LSA_UNICODE_STRING {
                        Length = (ushort)(r.Length * 2),
                        MaximumLength = (ushort)((r.Length + 1) * 2),
                        Buffer = ptr
                    };
                }
                LsaAddAccountRights(policy, sidBytes, rights, (uint)rights.Length);
            } catch {
            } finally {
                for (int i = 0; i < allocated.Count; i++) {
                    Marshal.FreeHGlobal(allocated[i]);
                }
                if (policy != IntPtr.Zero) LsaClose(policy);
            }
        }

        private static void EnsureInBuiltinUsersGroup(string username) {
            try {
                var usersSid = new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null);
                string fullGroup = ((NTAccount)usersSid.Translate(typeof(NTAccount))).Value;
                int slash = fullGroup.IndexOf('\\');
                string localGroup = slash >= 0 ? fullGroup.Substring(slash + 1) : fullGroup;
                var member = new LOCALGROUP_MEMBERS_INFO_3 { lgrmi3_domainandname = username };
                NetLocalGroupAddMembers(null, localGroup, 3u, ref member, 1u);
            } catch {}
        }

        private static string EnsureManagedSmbUser(string rawUser, string password, string callerAccount) {
            string username = (rawUser ?? "").Trim();
            if (username.Length < 1 || username.Length > 20 ||
                !Regex.IsMatch(username, @"^[A-Za-z0-9_-]+$") ||
                Regex.IsMatch(username, @"^[0-9]+$")) {
                throw new ArgumentException("SMB 专用用户名须为 1–20 位字母、数字、下划线或连字符，且不能全为数字。");
            }
            if (ReservedAccountNames.Contains(username) ||
                string.Equals(username, Environment.MachineName, StringComparison.OrdinalIgnoreCase)) {
                throw new ArgumentException("SMB 专用用户名 \"" + username + "\" 为系统保留名称，请使用其他名称（如 wocow_smb）。");
            }
            if (!string.IsNullOrEmpty(callerAccount)) {
                int slash = callerAccount.IndexOf('\\');
                string callerShort = slash >= 0 ? callerAccount.Substring(slash + 1) : callerAccount;
                if (string.Equals(username, callerShort, StringComparison.OrdinalIgnoreCase)) {
                    throw new ArgumentException("SMB 专用用户名不能与当前登录的 Windows 账户同名，请使用独立名称（如 wocow_smb）。");
                }
            }
            if (string.IsNullOrEmpty(password) || password.Length > 127) {
                throw new ArgumentException("请设置 1–127 位的 SMB 独立访问密码（Windows 默认禁止空密码通过局域网访问 SMB）。");
            }

            IntPtr infoPtr = IntPtr.Zero;
            int getErr = NetUserGetInfo(null, username, 1u, out infoPtr);
            if (getErr == 0) {
                string existingComment = "";
                try {
                    var existing = (USER_INFO_1)Marshal.PtrToStructure(infoPtr, typeof(USER_INFO_1));
                    existingComment = existing.usri1_comment ?? "";
                } finally {
                    if (infoPtr != IntPtr.Zero) NetApiBufferFree(infoPtr);
                }

                if (!existingComment.StartsWith(ManagedUserComment, StringComparison.Ordinal)) {
                    throw new InvalidOperationException(
                        "系统中已存在同名本地账户 \"" + username + "\"（非本软件创建），为保护系统安全不会修改其密码，请更换其他 SMB 专用用户名（如 wocow_smb）。");
                }

                var pwdInfo = new USER_INFO_1003 { usri1003_password = password };
                uint parmErr;
                int setPwdErr = NetUserSetInfo(null, username, 1003u, ref pwdInfo, out parmErr);
                if (setPwdErr != 0) ThrowFriendlyNetUserError(setPwdErr, username);

                var flagsInfo = new USER_INFO_1008 { usri1008_flags = ManagedUserFlags };
                NetUserSetInfo(null, username, 1008u, ref flagsInfo, out parmErr);
            } else if (getErr == 2221) { // NERR_UserNotFound
                var newUser = new USER_INFO_1 {
                    usri1_name = username,
                    usri1_password = password,
                    usri1_password_age = 0u,
                    usri1_priv = 1u, // USER_PRIV_USER
                    usri1_home_dir = null,
                    usri1_comment = ManagedUserComment,
                    usri1_flags = ManagedUserFlags,
                    usri1_script_path = null
                };
                uint parmErr;
                int addErr = NetUserAdd(null, 1u, ref newUser, out parmErr);
                if (addErr != 0) ThrowFriendlyNetUserError(addErr, username);
            } else {
                ThrowFriendlyNetUserError(getErr, username);
            }

            EnsureInBuiltinUsersGroup(username);
            HideFromWelcomeScreen(username);
            ConfigureSmbLogonRights(username);

            return Environment.MachineName + "\\" + username;
        }

        private static bool PipeExists(string pipeShortName) {
            WIN32_FIND_DATAW data;
            IntPtr h = FindFirstFileW(@"\\.\pipe\" + pipeShortName, out data);
            if (h == IntPtr.Zero || h == new IntPtr(-1)) return false;
            FindClose(h);
            return true;
        }

        private static void ForceDeleteEntry(ManagementObject entry, string name) {
            var delOpts = new DeleteOptions();
            delOpts.Context.Add("Force", true);
            try {
                entry.Delete(delOpts);
            } catch {
                int err = NetShareDel(null, name, 0);
                if (err != 0 && err != 2310) throw new Win32Exception(err);
            }
        }

        private static void CleanupOrCheckConflict(ManagementClass cls, string name) {
            using (var shares = cls.GetInstances()) {
                foreach (ManagementObject entry in shares) {
                    using (entry) {
                        string existingName = entry["Name"] as string;
                        if (!String.Equals(existingName, name, StringComparison.OrdinalIgnoreCase)) continue;
                        string desc = (entry["Description"] as string) ?? "";
                        bool isTemp = Convert.ToBoolean(entry["Temporary"]);
                        if (isTemp && desc.StartsWith(MarkerPrefix, StringComparison.Ordinal)) {
                            string oldId = desc.Substring(MarkerPrefix.Length).Trim();
                            Guid parsed;
                            if (Guid.TryParse(oldId, out parsed) && !PipeExists("WVD-SMB-" + parsed.ToString("D"))) {
                                ForceDeleteEntry(entry, existingName);
                                continue;
                            }
                        }
                        throw new InvalidOperationException("SMB 共享名 \"" + name + "\" 已被其他共享占用，请更换共享名。");
                    }
                }
            }
        }

        private static void InvokeCreateShare(ManagementClass cls, string name, string fullPath, string marker, bool readOnly, string[] accounts) {
            using (var input = cls.GetMethodParameters("CreateShare")) {
                input["Name"] = name;
                input["Path"] = fullPath;
                input["Description"] = marker;
                input["Temporary"] = true;
                input[readOnly ? "ReadAccess" : "ChangeAccess"] = accounts;
                using (var result = cls.InvokeMethod("CreateShare", input, null)) {
                    uint status = Convert.ToUInt32(result["ReturnValue"]);
                    if (status != 0) throw new Win32Exception(unchecked((int)status));
                }
            }
        }

        private static void Create(string name, string path, string[] accounts, bool readOnly, string marker) {
            if (String.IsNullOrWhiteSpace(name) || name.Length > 80 || name.EndsWith("$") ||
                name.EndsWith(".") || name != name.Trim() || Regex.IsMatch(name, @"[\\/:*?""<>|,;+=\[\]\x00-\x1f]"))
                throw new ArgumentException("Invalid SMB share name.");
            if (!Regex.IsMatch(path, @"^[a-zA-Z]:\\") || !Directory.Exists(path) ||
                new DriveInfo(path.Substring(0, 1)).DriveType == DriveType.Network)
                throw new ArgumentException("SMB requires a local drive or directory.");
            string fullPath = Path.GetFullPath(path);
            using (var cls = new ManagementClass(Namespace, "MSFT_SmbShare", null)) {
                CleanupOrCheckConflict(cls, name);
                try {
                    InvokeCreateShare(cls, name, fullPath, marker, readOnly, accounts);
                } catch {
                    if (accounts != null && accounts.Length > 1) {
                        InvokeCreateShare(cls, name, fullPath, marker, readOnly, new string[] { accounts[0] });
                    } else {
                        throw;
                    }
                }
            }
        }

        private static void Remove(string name, string marker) {
            using (var cls = new ManagementClass(Namespace, "MSFT_SmbShare", null))
            using (var shares = cls.GetInstances()) {
                foreach (ManagementObject entry in shares) {
                    using (entry) {
                        if (!String.Equals((string)entry["Name"], name, StringComparison.OrdinalIgnoreCase) ||
                            !String.Equals((string)entry["Description"], marker, StringComparison.Ordinal) ||
                            !Convert.ToBoolean(entry["Temporary"])) continue;
                        ForceDeleteEntry(entry, name);
                        return;
                    }
                }
            }
        }

        public static int Run(Dictionary<string, string> opts) {
            string id = Guid.Parse(opts["smb-lease"]).ToString("D");
            string marker = MarkerPrefix + id;
            using (var pipe = new NamedPipeClientStream(".", "WVD-SMB-" + id, PipeDirection.InOut,
                    PipeOptions.None, TokenImpersonationLevel.Identification)) {
                pipe.Connect(10000);
                using (var writer = new StreamWriter(pipe, new UTF8Encoding(false))) {
                    writer.AutoFlush = true;
                    string name = Decode(opts["share-name"]);
                    string callerAccount = Decode(opts["caller"]);
                    bool created = false;
                    try {
                        string authLine = ReadPipeLine(pipe);
                        if (string.IsNullOrEmpty(authLine)) {
                            throw new InvalidOperationException("Missing SMB authentication handshake.");
                        }
                        string primaryAccount;
                        string[] accessAccounts;
                        if (string.Equals(authLine, "CALLER", StringComparison.Ordinal)) {
                            primaryAccount = callerAccount;
                            accessAccounts = new string[] { callerAccount };
                        } else if (authLine.StartsWith("CUSTOM ", StringComparison.Ordinal)) {
                            string[] parts = authLine.Split(' ');
                            if (parts.Length != 3) {
                                throw new InvalidOperationException("Malformed SMB custom credentials.");
                            }
                            string customUser = Decode(parts[1]);
                            string customPassword = Decode(parts[2]);
                            primaryAccount = EnsureManagedSmbUser(customUser, customPassword, callerAccount);
                            if (!string.IsNullOrWhiteSpace(callerAccount) &&
                                !string.Equals(callerAccount, primaryAccount, StringComparison.OrdinalIgnoreCase)) {
                                accessAccounts = new string[] { primaryAccount, callerAccount };
                            } else {
                                accessAccounts = new string[] { primaryAccount };
                            }
                        } else {
                            throw new InvalidOperationException("Unsupported SMB auth mode.");
                        }

                        Create(name, Decode(opts["share-path"]), accessAccounts, opts["mode"] != "change", marker);
                        created = true;
                        writer.WriteLine("OK " + primaryAccount);
                        // Only a stop signal is accepted. Never execute commands from the pipe.
                        while (pipe.ReadByte() >= 0) {
                            try {
                                Remove(name, marker);
                                created = false;
                                writer.WriteLine("OK");
                                return 0;
                            } catch (Exception e) {
                                writer.WriteLine("ERROR " + e.Message.Replace('\n', ' '));
                            }
                        }
                    } catch (Exception e) {
                        if (!created && pipe.IsConnected) {
                            try { writer.WriteLine("ERROR " + e.Message.Replace('\n', ' ')); } catch { }
                        }
                        return 1;
                    } finally {
                        if (created) {
                            try { Remove(name, marker); } catch { }
                        }
                    }
                }
            }
            return 0;
        }
    }

    internal static class Program {
        private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);

        private static Dictionary<string, string> ParseArgs(string[] args) {
            var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < args.Length; i++) {
                string a = args[i];
                if (a.StartsWith("--")) {
                    string key = a.Substring(2);
                    if (i + 1 < args.Length && !args[i + 1].StartsWith("--")) {
                        map[key] = args[++i];
                    } else {
                        map[key] = "true";
                    }
                }
            }
            return map;
        }

        private static string GetArg(Dictionary<string, string> map, string key, string defVal) {
            string v;
            return map.TryGetValue(key, out v) ? v : defVal;
        }

        private static void WriteJsonOut(string outPath, object obj) {
            var ser = new JavaScriptSerializer();
            ser.MaxJsonLength = int.MaxValue;
            string json = ser.Serialize(obj);
            if (!string.IsNullOrEmpty(outPath)) {
                File.WriteAllText(outPath, json, Utf8NoBom);
            } else {
                Console.OutputEncoding = Encoding.UTF8;
                Console.WriteLine("WOCOW_JSON:" + json);
            }
        }

        private static int RunDaemon(Dictionary<string, string> opts) {
            string pipeName = GetArg(opts, "pipe", "WocowVirtualDiskHelper");
            string allowedSid = GetArg(opts, "allowed-sid", "");
            string configPath = GetArg(opts, "config", "");
            bool autoMount = opts.ContainsKey("auto-mount");

            bool createdNew;
            using (var mutex = new Mutex(true, @"Global\WocowVirtualDiskHelperMutex", out createdNew)) {
                if (!createdNew) return 0;

                if (autoMount && !string.IsNullOrEmpty(configPath)) {
                    try { DiskEngine.AutoMountBoot(configPath); } catch {}
                }

                var ps = new PipeSecurity();
                ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
                ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
                if (!string.IsNullOrEmpty(allowedSid)) {
                    try {
                        ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(allowedSid), PipeAccessRights.ReadWrite, AccessControlType.Allow));
                    } catch {}
                } else {
                    ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.AuthenticatedUserSid, null), PipeAccessRights.ReadWrite, AccessControlType.Allow));
                }

                var ser = new JavaScriptSerializer();
                ser.MaxJsonLength = int.MaxValue;
                bool running = true;

                while (running) {
                    using (var server = new NamedPipeServerStream(
                        pipeName,
                        PipeDirection.InOut,
                        4,
                        PipeTransmissionMode.Byte,
                        PipeOptions.None,
                        65536,
                        65536,
                        ps)) {
                        try {
                            server.WaitForConnection();
                            using (var reader = new StreamReader(server, Utf8NoBom, false, 65536, true))
                            using (var writer = new StreamWriter(server, Utf8NoBom, 65536, true)) {
                                writer.AutoFlush = true;
                                string line = reader.ReadLine();
                                if (!string.IsNullOrWhiteSpace(line)) {
                                    string reqId = "";
                                    Dictionary<string, object> resp;
                                    try {
                                        var req = ser.DeserializeObject(line) as Dictionary<string, object>;
                                        reqId = req != null && req.ContainsKey("id") ? Convert.ToString(req["id"]) : "";
                                        string act = req != null && req.ContainsKey("action") ? Convert.ToString(req["action"]) : "";
                                        var payload = req != null && req.ContainsKey("payload") ? req["payload"] as Dictionary<string, object> : null;
                                        if (act == "shutdown") {
                                            running = false;
                                            resp = new Dictionary<string, object> {
                                                { "id", reqId }, { "ok", true },
                                                { "data", new Dictionary<string, object> { { "stopped", true } } }
                                            };
                                        } else {
                                            object result = DiskEngine.ExecuteAction(act, payload);
                                            resp = new Dictionary<string, object> {
                                                { "id", reqId }, { "ok", true }, { "data", result }
                                            };
                                        }
                                    } catch (Exception ex) {
                                        resp = new Dictionary<string, object> {
                                            { "id", reqId }, { "ok", false }, { "error", ex.Message }
                                        };
                                    }
                                    writer.WriteLine(ser.Serialize(resp));
                                }
                            }
                        } catch {
                            Thread.Sleep(100);
                        }
                    }
                }
                return 0;
            }
        }

        [STAThread]
        public static int Main(string[] args) {
            // Native UAC self-elevation relay: WocowDiskHelper.exe --elevate <real args...>
            if (args.Length >= 2 && string.Equals(args[0], "--elevate", StringComparison.OrdinalIgnoreCase)) {
                try {
                    var sb = new StringBuilder();
                    for (int i = 1; i < args.Length; i++) {
                        if (i > 1) sb.Append(' ');
                        string a = args[i];
                        if (a.IndexOf(' ') >= 0 || a.IndexOf('\t') >= 0 || a.Length == 0) {
                            sb.Append('"').Append(a.Replace("\"", "\\\"")).Append('"');
                        } else {
                            sb.Append(a);
                        }
                    }
                    if (args[1] == "--smb-lease") {
                        // Capture the interactive identity before UAC (which may use another account).
                        sb.Append(" --caller ").Append(Convert.ToBase64String(Encoding.UTF8.GetBytes(WindowsIdentity.GetCurrent().Name)));
                    }
                    var psi = new ProcessStartInfo {
                        FileName = Assembly.GetExecutingAssembly().Location,
                        Arguments = sb.ToString(),
                        Verb = "runas",
                        UseShellExecute = true,
                        WindowStyle = ProcessWindowStyle.Hidden
                    };
                    using (var p = Process.Start(psi)) {
                        if (p == null) return 1;
                        p.WaitForExit();
                        return p.ExitCode;
                    }
                } catch {
                    return 1223; // ERROR_CANCELLED
                }
            }

            var opts = ParseArgs(args);
            string outPath = GetArg(opts, "out", "");

            try {
                if (opts.ContainsKey("smb-lease")) return SmbLease.Run(opts);
                if (opts.ContainsKey("daemon")) {
                    return RunDaemon(opts);
                }
                string taskName = GetArg(opts, "task", "WocowVirtualDiskHelper");
                if (opts.ContainsKey("service-status")) {
                    WriteJsonOut(outPath, new Dictionary<string, object> { { "ok", true }, { "data", TaskHelper.GetStatus(taskName) } });
                    return 0;
                }
                if (opts.ContainsKey("service-install")) {
                    string helperExe = GetArg(opts, "helper-exe", Assembly.GetExecutingAssembly().Location);
                    string configPath = GetArg(opts, "config", "");
                    string allowedSid = GetArg(opts, "allowed-sid", "");
                    string pipeName = GetArg(opts, "pipe", "WocowVirtualDiskHelper");
                    WriteJsonOut(outPath, new Dictionary<string, object> { { "ok", true }, { "data", TaskHelper.Install(taskName, helperExe, configPath, allowedSid, pipeName) } });
                    return 0;
                }
                if (opts.ContainsKey("service-uninstall")) {
                    WriteJsonOut(outPath, new Dictionary<string, object> { { "ok", true }, { "data", TaskHelper.Uninstall(taskName) } });
                    return 0;
                }

                string action = GetArg(opts, "action", "");
                if (string.IsNullOrEmpty(action)) {
                    throw new Exception("Missing --action argument.");
                }
                Dictionary<string, object> payload = null;
                string payloadPath = GetArg(opts, "payload", "");
                if (!string.IsNullOrEmpty(payloadPath) && File.Exists(payloadPath)) {
                    var ser = new JavaScriptSerializer();
                    ser.MaxJsonLength = int.MaxValue;
                    payload = ser.DeserializeObject(File.ReadAllText(payloadPath, Encoding.UTF8)) as Dictionary<string, object>;
                }
                object data = DiskEngine.ExecuteAction(action, payload);
                WriteJsonOut(outPath, new Dictionary<string, object> { { "ok", true }, { "data", data } });
                return 0;
            } catch (Exception ex) {
                WriteJsonOut(outPath, new Dictionary<string, object> { { "ok", false }, { "error", ex.Message } });
                return 1;
            }
        }
    }
}
