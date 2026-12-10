/**
 * Cognito Pre-Authentication Lambda Trigger
 * Checks if user has been approved by admin before allowing login
 */

exports.handler = async (event) => {
  // WHICH TRIGGER, FOR WHOM, AND NOTHING THE PERSON TYPED: the event carries their email, names and requested tier.
  console.log('Pre-authentication trigger:', JSON.stringify({ triggerSource: event.triggerSource, userName: event.userName }));

  // Get the user's custom attributes
  const approved = event.request.userAttributes['custom:approved'];

  // Check if user has been approved by admin
  if (approved !== 'true') {
    throw new Error('Your account is pending administrator approval. Please check back later.');
  }

  // User is approved, allow authentication to proceed
  return event;
};
