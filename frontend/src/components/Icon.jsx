// ─── Icon set — Lucide re-exports (§6: Lucide/Phosphor, stroke 1.75) ────────
// Every icon is stroke-based, inherits `currentColor`, and keeps the original
// import surface (52 names) and sizing API (className, e.g. "w-5 h-5").

import {
  Home, Users, BookOpen, Video, FileText, CreditCard, LogOut, Lock,
  MessageSquareText, Check, X, Plus, Pencil, Trash2, Banknote, Clock, Ban,
  ChartColumn, Calendar, Download, Smartphone, UserRound, MapPin, Megaphone,
  Target, StickyNote, Folder, CircleCheck, CircleX, Sparkles, GraduationCap,
  Library, ChevronDown, CirclePlay, Link, Paperclip, Image, Music, LayoutGrid,
  Sun, Moon, KeyRound, Menu, PanelLeftClose, Upload, Search, Shield, Monitor,
  Trophy, ThumbsUp, Lightbulb, Eye,
  Bell, SlidersHorizontal, Printer, CircleUser, Mail,
} from 'lucide-react';

function icon(LucideIcon, displayName) {
  function Icon({ strokeWidth = 1.75, ...props }) {
    return <LucideIcon strokeWidth={strokeWidth} {...props} />;
  }
  Icon.displayName = displayName;
  return Icon;
}

// ── Navigation & Sidebar ─────────────────────────────────────────────────────
export const HomeIcon = icon(Home, 'HomeIcon');
export const UsersIcon = icon(Users, 'UsersIcon');
export const BookIcon = icon(BookOpen, 'BookIcon');
export const VideoIcon = icon(Video, 'VideoIcon');
export const DocumentIcon = icon(FileText, 'DocumentIcon');
export const CreditCardIcon = icon(CreditCard, 'CreditCardIcon');
export const LogoutIcon = icon(LogOut, 'LogoutIcon');
export const LockIcon = icon(Lock, 'LockIcon');
export const ChatIcon = icon(MessageSquareText, 'ChatIcon');
export const CheckIcon = icon(Check, 'CheckIcon');
export const XIcon = icon(X, 'XIcon');
export const PlusIcon = icon(Plus, 'PlusIcon');
export const PencilIcon = icon(Pencil, 'PencilIcon');
export const TrashIcon = icon(Trash2, 'TrashIcon');
export const CashIcon = icon(Banknote, 'CashIcon');
export const ClockIcon = icon(Clock, 'ClockIcon');
export const BanIcon = icon(Ban, 'BanIcon');
export const ChartIcon = icon(ChartColumn, 'ChartIcon');

// ── Status, meta & content ───────────────────────────────────────────────────
export const CalendarIcon = icon(Calendar, 'CalendarIcon');
export const ClockFilledIcon = icon(Clock, 'ClockFilledIcon');
export const DiskIcon = icon(Download, 'DiskIcon');
export const DevicePhoneIcon = icon(Smartphone, 'DevicePhoneIcon');
export const UserTeacherIcon = icon(UserRound, 'UserTeacherIcon');
export const PinIcon = icon(MapPin, 'PinIcon');
export const MegaphoneIcon = icon(Megaphone, 'MegaphoneIcon');
export const TargetIcon = icon(Target, 'TargetIcon');
export const NoteIcon = icon(StickyNote, 'NoteIcon');
export const FolderIcon = icon(Folder, 'FolderIcon');
export const CheckCircleIcon = icon(CircleCheck, 'CheckCircleIcon');
export const XCircleIcon = icon(CircleX, 'XCircleIcon');
export const SparklesIcon = icon(Sparkles, 'SparklesIcon');
export const GraduationIcon = icon(GraduationCap, 'GraduationIcon');
export const BookStackIcon = icon(Library, 'BookStackIcon');
export const ChevronDownIcon = icon(ChevronDown, 'ChevronDownIcon');
export const PlayCircleIcon = icon(CirclePlay, 'PlayCircleIcon');
export const LinkIcon = icon(Link, 'LinkIcon');
export const PaperClipIcon = icon(Paperclip, 'PaperClipIcon');
export const PhotoIcon = icon(Image, 'PhotoIcon');
export const MusicalNoteIcon = icon(Music, 'MusicalNoteIcon');
export const PresentationIcon = icon(LayoutGrid, 'PresentationIcon');

// ── Sidebar utility ──────────────────────────────────────────────────────────
export const SunIcon = icon(Sun, 'SunIcon');
export const MoonIcon = icon(Moon, 'MoonIcon');
export const KeyIcon = icon(KeyRound, 'KeyIcon');
export const Bars3Icon = icon(Menu, 'Bars3Icon');
export const SidebarCollapseIcon = icon(PanelLeftClose, 'SidebarCollapseIcon');
export const ArrowUpTrayIcon = icon(Upload, 'ArrowUpTrayIcon');
export const SearchIcon = icon(Search, 'SearchIcon');
export const ShieldIcon = icon(Shield, 'ShieldIcon');
export const ComputerIcon = icon(Monitor, 'ComputerIcon');
export const TrophyIcon = icon(Trophy, 'TrophyIcon');
export const HandThumbUpIcon = icon(ThumbsUp, 'HandThumbUpIcon');
export const LightBulbIcon = icon(Lightbulb, 'LightBulbIcon');

// ── Shell: notifications, settings, profile, print ───────────────────────────
export const BellIcon = icon(Bell, 'BellIcon');
export const MailIcon = icon(Mail, 'MailIcon');
export const SettingsIcon = icon(SlidersHorizontal, 'SettingsIcon');
export const PrinterIcon = icon(Printer, 'PrinterIcon');
export const ProfileIcon = icon(CircleUser, 'ProfileIcon');
export const EyeIcon = icon(Eye, 'EyeIcon');
