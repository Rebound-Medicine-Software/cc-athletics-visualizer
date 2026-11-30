import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { subscribeToPostgresChanges } from '@/lib/realtimeSubscription';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from 'sonner';

/**
 * Subscribes to realtime inserts on platform_in_app_notifications for the
 * current user. Triggers a toast for high-priority notification types and
 * invalidates the notification queries so badges/feeds refresh instantly.
 *
 * Safe to mount multiple times (channel name is unique per user).
 */
const HIGH_PRIORITY_TYPES = new Set([
  'personal_best',
  'leader',
  'retest_due',
  'programme_milestone',
  'programme_completed',
  'streak',
]);

export const useRealtimeClientNotifications = () => {
  const { user } = useAuth();
  const qc = useQueryClient();

  useEffect(() => {
    if (!user?.id) return;
    return subscribeToPostgresChanges(
      {
        channelName: `client-notifications-${user.id}`,
        private: true,
        event: 'INSERT',
        table: 'platform_in_app_notifications',
        filter: `recipient_user_id=eq.${user.id}`,
      },
      (payload) => {
        const row = (payload as {
          new?: {
            metadata?: { notification_type?: string; priority?: string };
            priority?: string;
            severity?: string;
            title?: string;
            message?: string;
          };
        }).new ?? {};
        const meta = row.metadata ?? {};
        const type = meta.notification_type ?? 'default';
        const priority = meta.priority ?? (HIGH_PRIORITY_TYPES.has(type) ? 'high' : 'normal');

        // Refresh inbox + feed + unread badge
        qc.invalidateQueries({ queryKey: ['client-notifications-feed'] });
        qc.invalidateQueries({ queryKey: ['client-unread-notifications'] });

        if (priority === 'high' || HIGH_PRIORITY_TYPES.has(type)) {
          const fn = row.severity === 'success' ? toast.success
            : row.severity === 'warning' || row.severity === 'critical' ? toast.error
            : toast.message;
          fn(row.title ?? 'New update', {
            description: row.message ?? undefined,
            duration: 6000,
          });
        }
      },
    );
  }, [user?.id, qc]);
};
