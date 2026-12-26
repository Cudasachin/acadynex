import React from 'react';
import AcadynexMeetingRoom from './AcadynexMeetingRoom';

/**
 * MeetingRoom — gateway for the live classroom.
 *
 * plugNmeet is the only meeting engine. There used to be a
 * `joinUrl ? plugNmeet : LegacyMeetingRoom` fallback to the custom mediasoup
 * room; that fallback is the reason a missing or malformed join URL produced a
 * silently broken classroom instead of an error. A missing join URL is now a
 * hard failure with a retry (see AcadynexMeetingRoom).
 */
export default function MeetingRoom(props) {
  return <AcadynexMeetingRoom {...props} />;
}
